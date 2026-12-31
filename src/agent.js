import { createAnomalyLayer } from './body/anomalies.js';
import { createViewLog } from './body/viewlog.js';
import { installRespawn } from './body/respawn.js';
import { once } from 'node:events';
import { installOxygenIsolation } from './body/oxygen.js';
import { installWallGap } from './body/wall-gap.js';
import { installDamageTypes, causeLabel, formatHitAlert } from './body/hurt-cause.js';
import { installDifficulty, currentDifficulty } from './body/difficulty.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { initBot, isHostile } from './body/bot.js';
import { RANGED, WEAPON, bestWeapon, breakOffHealth, fleeOutcome, reflexChoice } from './body/reflex.js';
import * as skills from './skills/skills.js';
import * as survival from './skills/survival.js';
import * as perception from './skills/perception.js';
import { areaView } from './tools/game/area-view.js';
import * as world from './skills/world.js';
import { guardPlayerChat } from './body/chat-guard.js';
import { MailboxStore } from './comms/mailbox-store.js';
import { createSharedNotesTools } from './comms/shared-notes.js';
import { createNotesTools } from './tools/notes-tools.js';
import { renderPlan } from './comms/plan.js';
import {
    createGameTools,
    createObservation,
    createActionRunner,
    installSkillCompatibility,
    KEEP_MOVING_TOOLS,
    interruptsOnHit,
} from './tools/game-tools.js';
import { createWorkspaceTools } from './tools/workspace-tools.js';
import { createDirectoryTools } from './tools/directory-tools.js';
import { createWaitTool } from './tools/wait-tool.js';
import { createShellTools } from './tools/shell-tools.js';
import { loadToolsModule } from './tools/extra-tools.js';
import { createSharedExecTool } from './tools/shared-exec.js';
import { createE2bBackend, createLocalBackend } from './sandbox/shell-sandbox.js';
import { createDockerBackend } from './sandbox/docker.js';
import { createMinecraftSession } from './model/session.js';
import { paceBot } from './body/tickpace.js';
import { installDamageWake } from './body/damage.js';
import { buildSystemPrompt } from './prompt.js';
import { setSettings } from './skills/settings.js';
import { validateAgentConfig, safeError, errorTrace, runtimeStatus, isRefusedLateMutation } from './lifecycle.js';
import { createPlanTool, currentStep } from './tools/plan-tool.js';
import { createBuiltRegistry } from './body/built-registry.js';
import { ringOpenings } from './body/openings.js';
import { Vec3 } from 'vec3';
import { EXIT, kickText, isFatalKick, connectionMessage, activityLine } from './startup.js';

const EXIT_FOR = {
    startup_error: EXIT.error,
    unsafe_action: EXIT.error,
    uncaught_error: EXIT.error,
    unhandled_error: EXIT.error,
    checkpoint_error: EXIT.error,
    model_error: EXIT.error,
    connection_failed: EXIT.error,
    kicked: EXIT.reconnect,
    disconnected: EXIT.reconnect,
    kicked_fatal: EXIT.fatalKick,
};

const atom = (file, value) => {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, file);
};

const NOTES_SHOWN = 800;
const SHARED_SHOWN = 4;

export async function startAgent(settings, options = {}) {
    setSettings({ ...settings });
    const c = validateAgentConfig(settings),
        profile = settings.profile,
        name = profile.name;
    let shellTools = [],
        runShell = null;
    const root = c.stateRoot;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (existsSync(path.join(root, 'retired.json')))
        throw new Error(
            `Agent ${name} died with respawn disabled; delete ${path.join(root, 'retired.json')} to bring it back`,
        );
    const model = options.model ?? {};
    const apiKey = options.apiKey;
    const withImages = options.vision === true;
    const tickRate = Number(options.tickRate ?? 20);
    const telemetryPath = path.join(root, 'telemetry.jsonl');
    const record = (event, fields = {}) =>
        appendFileSync(
            telemetryPath,
            JSON.stringify({ time: new Date().toISOString(), agent: name, event, ...fields }) + '\n',
            { mode: 0o600 },
        );
    let runner,
        camera,
        mailbox,
        closing = false,
        status = 'starting';
    const timers = [],
        peers = [...(Array.isArray(profile.peers) ? profile.peers : [])];
    const team = profile.team === true;
    checkpoint();
    const bot = initBot(name);
    bot.pi_no_flight = options.allowFlight !== true;
    const pacer = paceBot(bot, { tickRate, emit: (e, f) => record(e, f) });
    installOxygenIsolation(bot);
    installWallGap(bot);
    installDamageTypes(bot);
    installDifficulty(bot);
    {
        const INTERACTIVE =
            /bed$|chest|door|gate|button|lever|furnace|crafting_table|anvil|barrel|shulker|hopper|dispenser|dropper|enchanting|smoker|loom|stonecutter|grindstone|cartography|smithing|note_block|repeater|comparator|bell|lectern|cake|beacon|brewing/;
        const wrap = () => {
            if (typeof bot.placeBlock !== 'function' || bot.placeBlock.sneakWrapped) return;
            const origPlace = bot.placeBlock.bind(bot);
            const wrapped = async (ref, face, ...rest) => {
                if (!INTERACTIVE.test(ref?.name ?? '')) return origPlace(ref, face, ...rest);
                const was = bot.getControlState('sneak');
                bot.setControlState('sneak', true);
                await new Promise(r => setTimeout(r, 120));
                try {
                    return await origPlace(ref, face, ...rest);
                } finally {
                    if (!was) bot.setControlState('sneak', false);
                }
            };
            wrapped.sneakWrapped = true;
            bot.placeBlock = wrapped;
        };
        wrap();
        bot.once('login', wrap);
        bot.once('spawn', wrap);
    }
    guardPlayerChat(bot._client);
    const actionRunner = createActionRunner(bot, {
        settleTimeoutMs: 8000,
        onFatal: () => void finish('unsafe_action'),
    });
    function checkpoint() {
        atom(path.join(root, 'status.json'), {
            agent: name,
            status,
            objective: profile.objective,
            updatedAt: new Date().toISOString(),
        });
    }
    async function finish(reason, { retired = false, message, exitCode } = {}) {
        if (closing) return;
        closing = true;
        status = reason;
        if (retired) atom(path.join(root, 'retired.json'), { at: new Date().toISOString(), reason });
        record('stopping', { reason, ...(message ? { message: String(message).slice(0, 500) } : {}) });
        options.onStop?.(reason, message);
        timers.forEach(clearTimeout);
        const hardStop = setTimeout(() => process.exit(0), 10000);
        try {
            await actionRunner.stop();
            await runner?.close();
            await camera?.close();
            pacer.close();
            for (const t of shellTools) await t.close?.();
        } catch {
            record('cleanup_error');
        }
        try {
            checkpoint();
            mailbox?.close();
            bot.quit('Agent stopped');
        } finally {
            clearTimeout(hardStop);
            process.exit(exitCode ?? EXIT_FOR[reason] ?? EXIT.ok);
        }
    }
    const receive = (source, text, kind = 'chat') => {
        if (closing || String(source).toLowerCase() === name.toLowerCase() || typeof text !== 'string' || !text.trim())
            return;
        const bounded = text.slice(0, 2000);
        if (kind === 'chat') mailbox?.receiveChat(source, bounded);
        if (kind === 'direct') {
            const id = mailbox?.receiveDM(source, bounded);
            if (id) seenDmId = Math.max(seenDmId, id);
            notifyMessage(source, bounded);
        }
        runner?.enqueue({ source, kind, text: bounded }, { key: `${kind}:${source}`, urgent: kind === 'direct' });
    };
    let seenDmId = 0,
        commandSeq = 0;
    // Recent operator orders stay in every observation so a command is not lost to history drift,
    // death or respawn. A newer order replaces conflicting older ones; the model judges conflicts.
    const operatorOrders = [];
    let lastSaid = null;
    // The agent's own task list (set_plan), kept on disk so a restart does not lose it.
    let myPlan = null;
    // When the current plan step became current, and how many actions you had taken by then, so the
    // observation can say how long you have been on it (plain counts; what to make of them is yours).
    // A rolling record of your own recent actions and inventory, summarised in each observation as
    // lastTenMinutes: counts only, the way you would remember what you have been doing lately.
    const RECENT_MS = 10 * 60 * 1000;
    const recentTools = [],
        inventoryHistory = [];
    const inventoryCounts = () => {
        const m = {};
        for (const i of bot?.inventory?.items?.() ?? []) m[i.name] = (m[i.name] ?? 0) + i.count;
        return m;
    };
    const recentSummary = () => {
        const now = Date.now();
        while (recentTools.length && now - recentTools[0].t > RECENT_MS) recentTools.shift();
        while (inventoryHistory.length > 1 && now - inventoryHistory[1].t > RECENT_MS) inventoryHistory.shift();
        const actions = {},
            failed = {};
        let placed = 0;
        for (const e of recentTools) {
            actions[e.tool] = (actions[e.tool] ?? 0) + 1;
            if (!e.ok) failed[e.tool] = (failed[e.tool] ?? 0) + 1;
            placed += e.placed;
        }
        if (!recentTools.length) return null;
        const then = inventoryHistory[0]?.counts ?? {},
            nowInv = inventoryCounts(),
            change = {};
        for (const k of new Set([...Object.keys(then), ...Object.keys(nowInv)])) {
            const d = (nowInv[k] ?? 0) - (then[k] ?? 0);
            if (d) change[k] = d > 0 ? `+${d}` : `${d}`;
        }
        return {
            actions,
            ...(Object.keys(failed).length ? { failed } : {}),
            inventoryChange: change,
            blocksPlaced: placed,
        };
    };
    let stepSince = null,
        actionsTaken = 0;
    const planFile = path.join(root, 'plan.json');
    try {
        if (existsSync(planFile)) myPlan = JSON.parse(readFileSync(planFile, 'utf8'));
    } catch {
        myPlan = null;
    }
    const ORDER_TTL_MS = 3600000;
    const orderLines = () => {
        const now = Date.now();
        while (operatorOrders.length && now - operatorOrders[0].at > ORDER_TTL_MS) operatorOrders.shift();
        return operatorOrders.map(o => ({
            from: o.from,
            order: o.text,
            secondsAgo: Math.round((now - o.at) / 1000),
            ...(o.speakerAt ? { speakerStoodAt: o.speakerAt } : {}),
        }));
    };
    const pendingMessages = [];
    const notifyMessage = (from, text) => {
        pendingMessages.push({ from, text: text.length > 200 ? `${text.slice(0, 200)}...` : text });
        if (pendingMessages.length > 10) pendingMessages.shift();
        // A teammate's message waits for the end of the current action instead of cancelling it:
        // interrupting work for every message turned short exchanges into lost gathers and builds.
        record('message_received', { from, text });
    };
    const messageAlert = () => {
        if (!pendingMessages.length) return null;
        const lines = pendingMessages.splice(0).map(m => `${m.from}: "${m.text}"`);
        return `NEW PRIVATE MESSAGE${lines.length > 1 ? 'S' : ''} (also in read_dms): ${lines.join(' | ')}. Reply with send_dm if it asks you something or changes the plan, then continue your work.`;
    };
    process.once('SIGINT', () => void finish('operator_stop'));
    process.once('SIGTERM', () => void finish('operator_stop'));
    process.once('uncaughtException', error => {
        record('uncaught_error', { ...safeError(error), ...errorTrace(error) });
        void finish('uncaught_error');
    });
    process.on('unhandledRejection', error => {
        if (isRefusedLateMutation(error)) {
            record('late_mutation_refused', safeError(error));
            return;
        }
        record('unhandled_error', { ...safeError(error), ...errorTrace(error) });
        void finish('unhandled_error');
    });
    const respawn = options.respawn !== false;
    let deathInfo = null,
        lastDeathMsg = '';
    bot.on('messagestr', m => {
        if (typeof m === 'string' && m.includes(name)) lastDeathMsg = m.slice(0, 200);
    });
    bot.on('death', () => {
        const p = bot.entity?.position;
        deathInfo = {
            at: new Date().toISOString(),
            pos: p ? `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}` : '?',
            food: bot.food,
            action: String(actionRunner?.status?.active?.name ?? actionRunner?.status?.active ?? '').slice(0, 80),
            msg: lastDeathMsg,
        };
    });
    const appendDeathLog = async () => {
        const d = deathInfo ?? { at: new Date().toISOString(), pos: '?', msg: '' };
        const line = `- ${d.at}: died at ${d.pos}${d.msg ? ` ("${d.msg}")` : ''}${d.action ? `; was doing ${d.action}` : ''}${d.food !== undefined ? `; hunger ${d.food}/20` : ''}. Respawned at world spawn.`;
        record('death_log', { line });
        try {
            if (runShell)
                await runShell.execute('death_log', {
                    cmd: `cd ~ && [ -f death_log.md ] || printf '# Death log\\n\\n' > death_log.md; printf '%s\\n' ${JSON.stringify(line).replace(/'/g, '')} >> death_log.md`,
                    timeoutSec: 30,
                });
        } catch (e) {
            record('death_log_failed', { e: String(e?.message ?? e).slice(0, 200) });
        }
        return line;
    };
    if (respawn)
        installRespawn(bot, {
            allowed: () => !closing && Date.now() < c.deadline,
            stopBody: () => actionRunner.stop(),
            pauseSession: () => runner?.cancel(),
            resumeSession: () => {
                void appendDeathLog().then(line => {
                    runner?.start();
                    runner?.enqueue(
                        {
                            kind: 'respawn',
                            text: `You ${line.replace(/^- [^ ]+: /, '')} Everything you carried dropped where you died and disappears after about 5 minutes; your inventory is now empty unless the observation shows otherwise. Blocks you placed in the world stay where they are.`,
                        },
                        { key: 'respawn', urgent: true },
                    );
                });
            },
            record: event => record(event),
            finish: reason => void finish(reason),
        });
    else bot.on('death', () => void finish('death', { retired: true }));
    let spawned = false,
        connectionError = null;
    const reconnecting = Number(options.attempt ?? 0) > 0;
    const failConnect = error =>
        void finish('connection_failed', {
            message: connectionMessage(error, settings.host, settings.port),
            exitCode: reconnecting ? EXIT.reconnect : EXIT.error,
        });
    bot.once('kicked', reason => {
        const text = kickText(reason);
        record('kicked', { reason: text.slice(0, 300) });
        void finish(isFatalKick(text) ? 'kicked_fatal' : 'kicked', { message: text });
    });
    bot.once('end', reason => {
        if (closing) return;
        if (!spawned) {
            failConnect(
                connectionError ?? new Error(`server closed the connection during login (${reason ?? 'no reason'})`),
            );
            return;
        }
        void finish('disconnected', { message: String(reason ?? 'connection closed') });
    });
    bot.on('error', error => {
        connectionError = error;
        record('connection_error', {
            code: error?.code ?? null,
            message: String(error?.message ?? error).slice(0, 300),
        });
    });
    if (Number.isFinite(c.deadline))
        timers.push(setTimeout(() => void finish('deadline'), Math.min(c.deadline - Date.now(), 2 ** 31 - 1)));
    try {
        try {
            await once(bot, 'spawn', { signal: AbortSignal.timeout(60000) });
        } catch (error) {
            if (error?.name === 'AbortError')
                throw new Error(`Timed out after 60s waiting to spawn on ${settings.host}:${settings.port}`);
            if (error?.code) {
                failConnect(error);
                return;
            }
            throw error;
        }
        spawned = true;
        const wantMode = profile.gameMode === 'creative' ? 'creative' : 'survival';
        bot.pi_game_mode = wantMode;
        if (bot.game.gameMode !== wantMode)
            throw new Error(
                `The server put ${name} in ${bot.game.gameMode} mode but the agent expects ${wantMode}. Pass --game-mode ${bot.game.gameMode}, or run "/gamemode ${wantMode} ${name}" on the server (or set its default game mode).`,
            );
        installSkillCompatibility(bot);
        record('spawn', { position: bot.entity.position, gameMode: bot.game.gameMode });
        mailbox = new MailboxStore(c.mailboxPath, name);
        if (!team) {
            bot.on('chat', (from, text) => receive(from, text));
            bot.on('whisper', (from, text) => receive(from, text, 'direct'));
        } else {
            bot.on('chat', (from, text) => {
                // "@all do X", "@Ada do X", or several names up front: "@Ada @Bram, do X" / "@Ada, @Bram: do X".
                const match = /^\s*((?:@[A-Za-z0-9_]+\b[\s,]*)+?)\s*(?:[:,]\s*)?([^@\s].*)$/is.exec(String(text ?? ''));
                if (!match) return;
                const named = match[1].match(/@[A-Za-z0-9_]+/g).map(n => n.slice(1).toLowerCase());
                const command = match[2].trim();
                const forAll = named.includes('all');
                if (!command || (!forAll && !named.includes(name.toLowerCase()))) return;
                const recipient = forAll ? 'all' : name;
                const sequence = ++commandSeq;
                // Where the speaker stood, when the game is tracking them (in range): "here" and "for me"
                // mean little to an agent that cannot see the speaker.
                const pe = bot.players?.[from]?.entity?.position;
                const speakerAt = pe ? { x: Math.round(pe.x), y: Math.round(pe.y), z: Math.round(pe.z) } : null;
                record('human_command', { from, recipient, text: command, sequence, speakerAt });
                operatorOrders.push({ from, text: command.slice(0, 300), at: Date.now(), speakerAt });
                if (operatorOrders.length > 3) operatorOrders.shift();
                runner?.enqueue(
                    {
                        source: from,
                        kind: 'human_command',
                        text: command,
                        recipient,
                        sequence,
                        ...(speakerAt ? { speakerStoodAt: speakerAt } : {}),
                    },
                    { key: `human_command:${sequence}`, urgent: true },
                );
            });
            timers.push(
                setInterval(() => {
                    if (closing || !mailbox) return;
                    try {
                        for (const m of mailbox.unreadPreview(20, 200))
                            if (m.id > seenDmId) {
                                seenDmId = m.id;
                                notifyMessage(m.sender, m.text);
                                runner?.enqueue(
                                    { source: m.sender, kind: 'direct', text: m.text },
                                    { key: `direct:${m.sender}`, urgent: true },
                                );
                            }
                    } catch (error) {
                        record('mailbox_poll_error', { message: String(error?.message ?? error).slice(0, 200) });
                    }
                }, 2000),
            );
        }
        let lowOxygen = false;
        installDamageWake(bot, () => runner, actionRunner);
        const hurtLog = [];
        let defendReflex = () => {};
        bot.on('death', () => {
            for (const ev of hurtLog) ev.shown = true;
        });
        bot.on('spawn', () => {
            for (const ev of hurtLog) ev.shown = true;
        });
        bot.on('entityHurt', (entity, source) => {
            if (entity !== bot.entity) return;
            const p = bot.entity.position,
                s = source?.position;
            const cause = bot.pi_lastDamageType ?? null;
            bot.pi_lastDamageType = null;
            const ev = {
                t: Date.now(),
                cause,
                by: source ? (source.username ?? source.displayName ?? source.name ?? 'unknown') : causeLabel(cause),
                id: source?.id ?? null,
                kind: source?.type ?? null,
                shown: false,
                at: s ? { x: Math.round(s.x), y: Math.round(s.y), z: Math.round(s.z) } : null,
                offset:
                    s && p
                        ? {
                              dx: Math.round(s.x - p.x),
                              dy: Math.round(s.y - p.y),
                              dz: Math.round(s.z - p.z),
                              distance: Math.round(s.distanceTo(p) * 10) / 10,
                          }
                        : null,
            };
            hurtLog.push(ev);
            if (hurtLog.length > 40) hurtLog.shift();
            if (source) bot.pi_lastAttacker = source.id;
            record('hurt', {
                by: ev.by,
                cause,
                id: ev.id,
                kind: ev.kind,
                attackerPos: ev.at,
                offset: ev.offset,
                distance: ev.offset?.distance ?? null,
                health: bot.health,
            });
            const who = source
                ? `${ev.by} (entity id ${ev.id}${ev.at ? `, at ${ev.at.x},${ev.at.y},${ev.at.z}` : ''}${ev.offset ? `, ${ev.offset.distance} blocks away` : ''})`
                : ev.by;
            if (source)
                runner?.enqueue(
                    { kind: 'hit', by: ev.by, id: ev.id, at: ev.at, health: bot.health },
                    { key: 'hit', urgent: true, interrupt: false, restart: true },
                );
            const act = String(actionRunner.status.active ?? '');
            if (act === 'attack') {
                if (!source && cause !== 'starve') bot.pi_attackStop = 'environment_damage';
                else if (source.id !== bot.pi_attackTargetId) {
                    // Several mobs at once is an ordinary fight: keep swinging and list them in the result.
                    // A player (or anything not hostile) hitting you is different enough to hand back.
                    if (ev.kind === 'hostile') (bot.pi_attackAlsoHitBy ??= new Set()).add(who.replace(/, at .*$/, ')'));
                    else bot.pi_attackStop = `hit_by_other: ${who}`;
                }
            } else if (
                interruptsOnHit(act, Boolean(source), {
                    hitsRecently: hurtLog.filter(h => h.id != null && Date.now() - h.t < 4000).length,
                    health: bot.health,
                })
            )
                actionRunner.interrupt(`Interrupted: you were hit by ${who}`);
            const shooter = RANGED.test(source?.name ?? '');
            if (
                profile.selfDefense !== false &&
                source &&
                ev.kind === 'hostile' &&
                ((ev.offset?.distance ?? 99) <= 4.5 || (shooter && (ev.offset?.distance ?? 99) <= 24))
            )
                defendReflex(source.id, ev.by, shooter);
            bot.emit('pi_hit', {
                by: ev.by,
                id: ev.id,
                distance: ev.offset?.distance ?? null,
                health: Math.round(bot.health),
            });
        });
        bot.on('pi_tool_result', (tool, result) => record('tool_result', { tool, result }));
        bot.on('breath', () => {
            const low = bot.oxygenLevel < 10;
            if (low && !lowOxygen)
                runner?.enqueue(
                    { kind: 'low_oxygen', oxygen: bot.oxygenLevel },
                    {
                        key: 'oxygen',
                        urgent: true,
                        interrupt:
                            Boolean(actionRunner.status.active) &&
                            !KEEP_MOVING_TOOLS.has(String(actionRunner.status.active)),
                    },
                );
            lowOxygen = low;
        });
        const built = createBuiltRegistry(path.join(team ? path.dirname(c.mailboxPath) : root, 'placed-blocks.jsonl'), {
            agent: name,
        });
        // diggingCompleted reports the block after it broke (air), so name it before digging starts.
        const dig = bot.dig.bind(bot);
        bot.dig = async (block, ...rest) => {
            const name = block?.name;
            const position = block?.position;
            const result = await dig(block, ...rest);
            record('dig', { block: name, position });
            if (position) built.remove(position);
            return result;
        };
        bot.on('blockPlaced', (_old, block) => {
            if (!block || /^(air|cave_air|void_air)$/.test(block.name)) return;
            record('place', { block: block.name, position: block.position });
            built.add(block.position, block.name);
        });
        const { Camera } = withImages ? await import('./vision/camera.js') : {};
        if (withImages)
            camera = new Camera(bot, path.join(root, 'frames'), {
                viewDistance: 3,
                width: 640,
                height: 416,
                timeoutMs: 20000,
            });
        let lastFrame;
        const captureFrame = async ({ signal }) => {
            signal?.throwIfAborted();
            const t0 = Date.now();
            const file = `${await camera.capture()}.jpg`;
            const filePath = path.join(camera.fp, file);
            const data = await readFile(filePath);
            signal?.throwIfAborted();
            if (lastFrame && lastFrame !== filePath) await unlink(lastFrame).catch(() => {});
            lastFrame = filePath;
            record('frame', { captureMs: Date.now() - t0, bytes: data.length });
            return {
                data: data.toString('base64'),
                mimeType: 'image/jpeg',
                ...camera.metadata,
                capturedAt: new Date().toISOString(),
            };
        };
        const anomalies = createAnomalyLayer(profile.anomalies, {
            onApply: detail => record('anomaly_applied', detail),
        });
        const observeWorld = createObservation({
            bot,
            anomalies,
            perception,
            world,
            captureFrame: withImages ? captureFrame : undefined,
            mailbox,
        });
        const viewLog = createViewLog({
            bot,
            isVisible: perception.isEntityVisible,
            exclude: entity => peers.includes(entity.username),
            transform: anomalies.apply,
        });
        timers.push(
            setInterval(() => {
                if (closing) return;
                try {
                    viewLog.poll();
                } catch (error) {
                    record('view_log_error', safeError(error));
                }
            }, 400),
        );
        // Living entities carry their health in metadata slot 9 (1.21); absent for some entities.
        const mobHealth = e => {
            const h = e?.health ?? e?.metadata?.[9];
            return typeof h === 'number' ? h : null;
        };
        let hitInfoAt = -Infinity;
        const hitAlert = () => {
            const unseen = hurtLog.filter(ev => !ev.shown);
            if (!unseen.length) return null;
            hitInfoAt = Date.now();
            for (const ev of unseen) ev.shown = true;
            const ids = [...new Set(unseen.map(ev => ev.id).filter(id => id != null))];
            const attackers = ids
                .map(id => bot.entities?.[id])
                .filter(Boolean)
                .map(e => ({ id: e.id, name: e.displayName ?? e.name, health: mobHealth(e) }));
            return formatHitAlert(unseen, bot.health, { held: bot.heldItem?.name ?? null, attackers });
        };
        const alerts = () => [hitAlert(), messageAlert()].filter(Boolean).join('\n') || null;
        // What each teammate is doing, from the status file its own process writes every few seconds.
        // Fresh files only: an agent that stopped or crashed drops out rather than showing stale plans.
        const teamView = () => {
            const me = bot.entity?.position;
            const out = [];
            for (const peer of peers) {
                try {
                    const file = path.join(path.dirname(root), peer, 'runtime-status.json');
                    if (!existsSync(file)) continue;
                    const st = JSON.parse(readFileSync(file, 'utf8'));
                    if (Date.now() - Date.parse(st.at) > 20000 || !st.position) continue;
                    const p = st.position;
                    out.push({
                        name: peer,
                        position: { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) },
                        ...(me ? { distance: Math.round(Math.hypot(p.x - me.x, p.y - me.y, p.z - me.z)) } : {}),
                        ...(st.action ? { action: st.action } : {}),
                        ...(st.planStep ? { planStep: st.planStep } : {}),
                        ...(built.areaOf(peer) ? { built: built.areaOf(peer) } : {}),
                        ...(st.said && Date.now() - Date.parse(st.saidAt) < 300000
                            ? {
                                  lastSaid: st.said,
                                  saidSecondsAgo: Math.round((Date.now() - Date.parse(st.saidAt)) / 1000),
                              }
                            : {}),
                    });
                } catch {
                    // A half-written or unreadable file just leaves that teammate out this time.
                }
            }
            return out;
        };
        // What the agent wrote down for itself, and the team's latest shared notes, so a lesson
        // written once keeps applying after it has scrolled out of the conversation.
        const notesView = () => {
            const out = {};
            try {
                const file = path.join(root, 'notes.md');
                const t = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
                if (t) out.mine = t.length > NOTES_SHOWN ? `...${t.slice(-NOTES_SHOWN)}` : t;
            } catch {}
            try {
                const file = path.join(path.dirname(c.mailboxPath), 'shared-notes.jsonl');
                if (existsSync(file))
                    out.shared = readFileSync(file, 'utf8')
                        .split('\n')
                        .filter(Boolean)
                        .slice(-SHARED_SHOWN)
                        .map(line => {
                            const n = JSON.parse(line);
                            const body = String(n.note ?? n.text ?? '');
                            return `${n.agent ?? n.from ?? '?'}: ${body.length > 200 ? `${body.slice(0, 200)}...` : body}`;
                        });
            } catch {}
            return out;
        };
        // The shape of the agent's own build as top-down grids (what it can see of it), so walls,
        // gaps and the inside read at a glance instead of from corner coordinates.
        const buildShape = area => {
            const { from, to } = area ?? {};
            if (!from || !to || !bot.entity?.position) return null;
            if (to.x - from.x > 11 || to.z - from.z > 11 || to.y - from.y > 5) return null;
            try {
                const v = areaView(bot, b => perception.isBlockFaceVisible(bot, b, 32), {
                    x1: from.x - 1,
                    z1: from.z - 1,
                    x2: to.x + 1,
                    z2: to.z + 1,
                    y: from.y,
                    layers: to.y - from.y + 1,
                });
                return {
                    reading: v.reading,
                    layers: Object.fromEntries(v.layers.map(l => [`y${l.y}`, l.rows])),
                    legend: v.legend,
                };
            } catch {
                return null;
            }
        };
        const observe = async options => {
            const current = await observeWorld(options);
            const alert = hitAlert();
            const orders = team ? orderLines() : [];
            const leftView = viewLog.drain();
            const teammates = team ? teamView() : [];
            let mine = team ? built.areaOf(name, { layers: true }) : null;
            if (mine) {
                const holes = ringOpenings(mine, (x, y, z) => bot.blockAt?.(new Vec3(x, y, z)));
                if (holes) mine = { ...mine, ...holes };
                const shape = buildShape(mine);
                if (shape) mine = { ...mine, shape };
            }
            if (!inventoryHistory.length || Date.now() - inventoryHistory.at(-1).t > 30000)
                inventoryHistory.push({ t: Date.now(), counts: inventoryCounts() });
            const recent = team ? recentSummary() : null;
            const notes = team ? notesView() : null;
            const state = {
                ...(alert ? { alert } : {}),
                ...(orders.length ? { operatorOrders: orders } : {}),
                ...(leftView.length ? { leftView } : {}),
                ...(teammates.length ? { teammates } : {}),
                ...(myPlan ? { myPlan } : {}),
                ...(myPlan && stepSince && stepSince.task === currentStep(myPlan)
                    ? {
                          onCurrentStepFor: `${Math.round((Date.now() - stepSince.at) / 60000)} min, ${actionsTaken - stepSince.actions} actions`,
                      }
                    : {}),
                ...(mine ? { youBuilt: mine } : {}),
                ...(recent ? { lastTenMinutes: recent } : {}),
                ...(notes?.mine ? { yourNotes: notes.mine } : {}),
                ...(notes?.shared?.length ? { sharedNotes: notes.shared } : {}),
                ...current.state,
            };
            if (team) {
                delete state.recentPublicChat;
                if (typeof state.messaging === 'string') state.messaging = state.messaging.split(';')[0] + '.';
            }
            return { ...current, state };
        };
        const plan = {
            read: ({ query, before }) => {
                const text = existsSync(c.planPath) ? readFileSync(c.planPath, 'utf8') : '';
                return renderPlan(text, query, before);
            },
            append: text => {
                appendFileSync(c.planPath, `\n\n## Update from ${name}\n${text}\n`, { mode: 0o600 });
                return { appended: true };
            },
        };
        const extraTools =
            !team && options.toolsModule
                ? await loadToolsModule(options.toolsModule, { bot, name, team, options: options.toolOptions ?? {} })
                : [];
        // Self-defense reflex: a hostile mob hitting you in melee range while you are not doing
        // anything gets swung at for up to 10 s (holding your ground), or run from when the fight is
        // one you are losing (see body/reflex.js), the way a player's hands react before they have
        // thought it through. Any action you choose takes over at once.
        // Off with "selfDefense": false.
        let reflexBusy = false;
        // Long enough to sprint past the distance flee aims for (42 blocks from a zombie) through
        // trees; any action the model asks for takes over at once.
        const REFLEX_FLEE_S = 20;
        defendReflex = (id, by, ranged = false) => {
            if (reflexBusy) return;
            reflexBusy = true;
            setTimeout(async () => {
                // Work actions the model asks for meanwhile wait on this (see core.js), so the agent is not
                // walked back into the mob mid-escape.
                let reflexDone;
                bot.pi_reflex = { done: new Promise(r => (reflexDone = r)) };
                const attack = gameTools.find(t => t.name === 'attack');
                const stop = new AbortController();
                const yieldTo = () => stop.abort(new Error('reflex yielded'));
                bot.once('pi_action_requested', yieldTo);
                const flee = gameTools.find(t => t.name === 'flee');
                const me = bot.entity?.position;
                const hostilesNear = Object.values(bot.entities ?? {}).filter(
                    e => e !== bot.entity && isHostile(e) && me && e.position?.distanceTo?.(me) <= 8,
                ).length;
                const armed = (bot.inventory?.items?.() ?? []).some(i => WEAPON.test(i.name));
                const choice = flee ? reflexChoice({ health: bot.health, hostilesNear, armed, ranged }) : 'fight';
                // The choice to stand and fight counted the weapon in the inventory; put it in hand.
                const drawWeapon = async () => {
                    const w = bestWeapon(bot.inventory?.items?.() ?? []);
                    if (w && bot.heldItem?.name !== w.name) await bot.equip?.(w, 'hand').catch(() => {});
                };
                let brokeOff = false;
                const onHealth = () => {
                    if (bot.health <= breakOffHealth(armed) && !brokeOff) {
                        brokeOff = true;
                        stop.abort(new Error('reflex breaking off'));
                    }
                };
                try {
                    // The hit that brought the reflex here also interrupted the work in hand (gather, place
                    // and so on); give that a moment to unwind rather than skip as if the agent were busy.
                    for (
                        let i = 0;
                        i < 15 && actionRunner.status.active && interruptsOnHit(actionRunner.status.active, true);
                        i++
                    )
                        await new Promise(r => setTimeout(r, 100));
                    if (!attack || actionRunner.status.active || !(bot.health > 0) || !bot.entities?.[id]) {
                        record('reflex_skipped', {
                            by,
                            id,
                            why: actionRunner.status.active
                                ? `action ${actionRunner.status.active} running`
                                : !bot.entities?.[id]
                                  ? 'attacker gone'
                                  : 'no attack tool or dead',
                        });
                        return;
                    }
                    if (choice === 'flee') {
                        const out = await flee.execute('reflex', { id, seconds: REFLEX_FLEE_S }, stop.signal);
                        const r = out?.details?.result ?? out?.details ?? {};
                        record('reflex', { by, id, choice, hostilesNear, armed, result: r });
                        if (r.error || r.cancelled) return;
                        // Pinned with nowhere to run: the pathfinder cannot route through the mobs standing in
                        // the gaps, so running again only takes more hits. Swing back as a player would; the
                        // knockback opens room, and the next hit brings the reflex back to try running again.
                        if (r.cornered && !r.safe && bot.health > 0 && !stop.signal.aborted) {
                            const pos = bot.entity?.position;
                            const foe =
                                [bot.entities?.[id], ...Object.values(bot.entities ?? {})]
                                    .filter(
                                        e =>
                                            e &&
                                            e !== bot.entity &&
                                            isHostile(e) &&
                                            pos &&
                                            e.position?.distanceTo?.(pos) <= 4,
                                    )
                                    .sort((p, q) => p.position.distanceTo(pos) - q.position.distanceTo(pos))[0] ?? null;
                            if (foe) {
                                await drawWeapon();
                                const out = await attack.execute(
                                    'reflex',
                                    { id: foe.id, chase: false, seconds: 6, stop_at_health: 0 },
                                    stop.signal,
                                );
                                const fr = out?.details?.result ?? out?.details ?? {};
                                record('reflex', { by, id: foe.id, choice: 'cornered_fight', result: fr });
                                if (!(fr.error || fr.cancelled) && fr.swings > 0)
                                    runner?.enqueue(
                                        {
                                            kind: 'reflex',
                                            text: `Your reflexes tried to run from ${by} ${id} but you were cornered, so you swung back at ${foe.name ?? 'it'} ${foe.id}: ${fr.landed ?? 0} hits landed${fr.targetDied ? ', it died' : ''}; health now ${Math.round(bot.health)}/20.`,
                                        },
                                        { key: 'reflex', urgent: false },
                                    );
                                return;
                            }
                        }
                        runner?.enqueue(
                            {
                                kind: 'reflex',
                                text: `Your reflexes made you run from ${by} ${id} (${hostilesNear} hostile${hostilesNear === 1 ? '' : 's'} near, health ${Math.round(bot.health)}/20${armed ? '' : ', no weapon'})${fleeOutcome(r)}.`,
                            },
                            { key: 'reflex', urgent: false },
                        );
                        return;
                    }
                    bot.on('health', onHealth);
                    await drawWeapon();
                    const out = await attack.execute('reflex', { id, chase: false, seconds: 10 }, stop.signal);
                    bot.off('health', onHealth);
                    if (brokeOff && flee && bot.health > 0) {
                        const away = new AbortController();
                        const yieldRun = () => away.abort(new Error('reflex yielded'));
                        bot.once('pi_action_requested', yieldRun);
                        const run = await flee
                            .execute('reflex', { id, seconds: REFLEX_FLEE_S }, away.signal)
                            .finally(() => bot.off('pi_action_requested', yieldRun));
                        const ran = run?.details?.result ?? {};
                        record('reflex', { by, id, choice: 'broke_off', result: ran });
                        runner?.enqueue(
                            {
                                kind: 'reflex',
                                text: `Your reflexes swung back at ${by} ${id}, then ran when your health fell to ${Math.round(bot.health)}/20${fleeOutcome(ran)}.`,
                            },
                            { key: 'reflex', urgent: false },
                        );
                        return;
                    }
                    const r = out?.details?.result ?? out?.details ?? {};
                    record('reflex', { by, id, choice, result: r });
                    // Gave way to the agent's own action, or never got a swing in: nothing worth saying.
                    if (r.error || r.cancelled || !(r.swings > 0)) return;
                    runner?.enqueue(
                        {
                            kind: 'reflex',
                            text: `Your reflexes made you swing back at ${by} ${id}: ${r.landed ?? 0} hits landed${r.targetDied ? ', it died' : ''}; health now ${Math.round(bot.health)}/20.`,
                        },
                        { key: 'reflex', urgent: false },
                    );
                } catch (error) {
                    // Yielded to the agent's own action, or the fight ended early; nothing to tell the agent.
                    record('reflex_ended', { by, id, choice, why: String(error?.message ?? error).slice(0, 160) });
                } finally {
                    bot.off('pi_action_requested', yieldTo);
                    bot.off('health', onHealth);
                    reflexBusy = false;
                    bot.pi_reflex = null;
                    reflexDone();
                }
            }, 300);
        };
        const gameTools = createGameTools({
            extraTools,
            built,
            bot,
            mailbox,
            skills: { ...skills, ...survival },
            observe,
            actionRunner,
            perception,
            world,
            plan: team ? undefined : plan,
            peers,
            perStepFrames: withImages,
            whisperPlayers: !team,
            publicStatusUpdates: team && profile.publicStatusUpdates,
            optionalTools: options.optionalTools ?? [],
        }).filter(t => !team || !['read_chat', 'read_plan', 'append_plan'].includes(t.name));
        let workspaceTools = team
            ? []
            : await createWorkspaceTools({
                  privateRoot: path.join(root, 'workspace'),
                  sharedRoot: c.sharedRoot,
                  onWait: until => runner.requestWait(until),
              });
        if (team)
            workspaceTools = workspaceTools.map(t => {
                if (!t.parameters?.properties?.scope) return t;
                const parameters = {
                    ...t.parameters,
                    properties: { ...t.parameters.properties, scope: { type: 'string', enum: ['private'] } },
                };
                return {
                    ...t,
                    parameters,
                    description: t.description
                        .replace('your private or explicitly shared workspace', 'your private workspace')
                        .replace(/ or (the )?explicitly shared (artifacts|workspace)/, ''),
                    execute: (id, args, signal) =>
                        args?.scope === 'private'
                            ? t.execute(id, args, signal)
                            : Promise.reject(
                                  new Error('Only scope private exists; use shared_exec for the shared machine.'),
                              ),
                };
            });
        if (team)
            for (const t of gameTools)
                if (t.name === 'message_status') {
                    const run = t.execute;
                    t.description = 'Your unread DM counts; does not mark read.';
                    t.execute = async (...args) => {
                        const r = await run(...args);
                        const c = r?.content?.[0];
                        if (c?.type === 'text') c.text = c.text.replace(/; public chat: \d+ \(mentions: \d+\)/, '');
                        return r;
                    };
                }
        const tools = [...gameTools, ...workspaceTools];
        tools.push(
            createPlanTool({
                set: steps => {
                    myPlan = steps;
                    const step = currentStep(steps);
                    if (step !== stepSince?.task)
                        stepSince = step ? { task: step, at: Date.now(), actions: actionsTaken } : null;
                    atom(planFile, steps);
                    record('plan_set', { steps });
                },
            }),
        );
        if (team) {
            tools.push(createWaitTool({ requestWait: until => runner.requestWait(until) }));
            tools.push(...createDirectoryTools({ bot, peers, self: name }));
            tools.push(
                ...createSharedNotesTools({
                    file: path.join(path.dirname(c.mailboxPath), 'shared-notes.jsonl'),
                    agent: name,
                }),
            );
            tools.push(
                ...createNotesTools({ file: path.join(root, 'notes.md'), referenceDir: options.referenceDir ?? null }),
            );
        }
        if (team && options.sharedMachineSocket)
            tools.push(
                createSharedExecTool({
                    socketPath: options.sharedMachineSocket,
                    agentName: name,
                    record,
                    sharedPath: options.sharedMachinePath ?? '/shared',
                    vm: options.sharedMachineVm !== false,
                }),
            );
        const sandbox = options.sandbox ?? { kind: 'none' };
        if (sandbox.kind !== 'none') {
            const backend =
                sandbox.kind === 'e2b'
                    ? createE2bBackend({
                          apiKey: sandbox.apiKey,
                          template: sandbox.template || undefined,
                          agentName: name,
                          cohort: options.cohort,
                          sharedDir: c.sharedRoot,
                          privateDir: path.join(root, 'workspace', 'shell-bin'),
                          statePath: path.join(root, 'e2b-sandbox.json'),
                          sandboxTimeoutMs: 3 * 3600000,
                      })
                    : sandbox.kind === 'docker'
                      ? createDockerBackend({
                            agentName: name,
                            workdir: path.join(root, 'workspace', 'shell-home'),
                            sharedDir: c.sharedRoot,
                            image: sandbox.image || undefined,
                            memory: sandbox.memory || undefined,
                            cpus: sandbox.cpus || undefined,
                        })
                      : createLocalBackend({
                            workdir: path.join(root, 'workspace', 'shell-home'),
                            sharedDir: c.sharedRoot,
                        });
            shellTools = createShellTools({
                backend,
                invoke: (n, a) => runner.invokeTool(n, a),
                toolList: () => tools,
                log: m => record('shell_log', { message: String(m).slice(0, 500) }),
            });
            tools.push(...shellTools);
            runShell = shellTools.find(t => t.name === 'run_shell') ?? null;
            if (runShell)
                void runShell
                    .execute('memory', {
                        cmd: 'test -e ~/memory.md || printf "# memory\\n" > ~/memory.md; wc -c ~/memory.md',
                        timeoutSec: 60,
                    })
                    .then(r => record('memory_md_ready', { text: String(r?.content?.[0]?.text ?? '').slice(0, 120) }))
                    .catch(err => record('memory_md_failed', { e: String(err?.message ?? err).slice(0, 200) }));
            if (typeof profile.soul === 'string' && profile.soul && runShell)
                void runShell
                    .execute('soul', {
                        cmd: `printf %s ${Buffer.from(profile.soul + '\n').toString('base64')} | base64 -d > ~/soul.md && cat ~/soul.md`,
                        timeoutSec: 60,
                    })
                    .then(r =>
                        record(r?.isError || r?.details?.ok === false ? 'soul_write_failed' : 'soul_written', {
                            text: String(r?.content?.[0]?.text ?? '').slice(0, 200),
                        }),
                    )
                    .catch(err => record('soul_write_failed', { e: String(err?.message ?? err).slice(0, 200) }));
        }
        const prompt = buildSystemPrompt({
            name,
            objective: profile.objective,
            gameMode: wantMode,
            difficulty: currentDifficulty(bot),
            team,
            personality: profile.personality,
            soul: profile.soul,
            tickRate,
            vision: withImages,
            respawn,
            sandbox: Boolean(runShell),
            sharedMachine: tools.some(t => t.name === 'shared_exec'),
            sharedPath: options.sharedMachinePath ?? '/shared',
            canFly: !bot.pi_no_flight,
            publicStatusUpdates: team && profile.publicStatusUpdates,
        });
        runner = await createMinecraftSession({
            agentId: name,
            cwd: process.cwd(),
            sessionDir: path.join(root, 'pi-sessions'),
            systemPrompt: prompt,
            apiKey,
            model,
            modelsPath: options.modelsPath,
            thinkingLevel: options.thinkingLevel,
            resumeThinkingLevel: 'minimal',
            reconnected: reconnecting,
            tools,
            maxModelCalls: Number.MAX_SAFE_INTEGER,
            maxToolCalls: Number.MAX_SAFE_INTEGER,
            continuous: true,
            turnHeadline: alerts,
            toolResultNote: alerts,
            hitInfoAt: () => hitInfoAt,
            hitRestartMs: 2000,
            observe: async ({ signal, events, step }) => {
                const current = await observe({ signal });
                if (withImages && !current.frame) throw new Error('Fresh first-person image required');
                record('observation', {
                    step,
                    events,
                    text: JSON.stringify(current.state),
                    image: withImages ? (current.frame?.metadata ?? true) : false,
                });
                return {
                    text: JSON.stringify({ ...current.state }),
                    images: withImages
                        ? [{ type: 'image', data: current.frame.data, mimeType: current.frame.mimeType }]
                        : [],
                };
            },
            telemetry: event => {
                if (event?.tool && !['set_plan', 'observe_world', 'inventory'].includes(event.tool)) {
                    actionsTaken++;
                    let placed = 0;
                    try {
                        const r = JSON.parse(String(event.result ?? '{}'))?.result;
                        placed =
                            typeof r?.placedCount === 'number'
                                ? r.placedCount
                                : r?.placed && !Array.isArray(r.placed)
                                  ? 1
                                  : Array.isArray(r?.placed)
                                    ? r.placed.length
                                    : 0;
                    } catch {
                        placed = 0;
                    }
                    if (!['place', 'place_line', 'place_box'].includes(event.tool)) placed = 0;
                    recentTools.push({ t: Date.now(), tool: event.tool, ok: event.success !== false, placed });
                }
                record('tool', event);
                options.onActivity?.(activityLine(event));
            },
            onModelMessage: message => record('model_message', { message }),
            onText: text => {
                lastSaid = { text: text.replace(/\s+/g, ' ').slice(0, 160), at: Date.now() };
                options.onActivity?.(`"${text.replace(/\s+/g, ' ').slice(0, 300)}"`);
            },
            onModelError: message => options.onActivity?.(`model error, will retry: ${message.slice(0, 300)}`),
            onFatal: message => void finish('model_error', { message: `Model request failed: ${message}` }),
            onEventsDelivered: ({ events }) =>
                record('events_delivered', {
                    events: events.map(e => ({
                        kind: e.kind,
                        source: e.source ?? null,
                        sequence: e.sequence ?? null,
                        text: e.text ?? null,
                    })),
                }),
            cycleTelemetry: event => record('cycle', event),
            diagnostics: event =>
                appendFileSync(path.join(root, 'diagnostics.jsonl'), JSON.stringify({ agent: name, ...event }) + '\n', {
                    mode: 0o600,
                }),
        });
        timers.push(
            setInterval(() => {
                if (closing) return;
                try {
                    checkpoint();
                    atom(path.join(root, 'runtime-status.json'), {
                        ...runtimeStatus(runner, actionRunner, bot),
                        ...(lastSaid ? { said: lastSaid.text, saidAt: new Date(lastSaid.at).toISOString() } : {}),
                        ...(currentStep(myPlan) ? { planStep: currentStep(myPlan) } : {}),
                    });
                } catch {
                    void finish('checkpoint_error');
                }
            }, 3000),
        );
        options.onSession?.(runner.sessionInfo ?? {});
        status = 'running';
        checkpoint();
        record('ready', { tools: tools.map(t => t.name), nextWakeAt: runner.nextWakeAt });
        const at = bot.entity?.position;
        options.onReady?.({
            tools: tools.map(t => t.name),
            position: at ? `${Math.round(at.x)},${Math.round(at.y)},${Math.round(at.z)}` : null,
        });
        runner.start();
    } catch (error) {
        record('startup_error', { ...safeError(error), message: String(error?.message ?? error).slice(0, 500) });
        await finish('startup_error', { message: String(error?.message ?? error) });
    }
}
