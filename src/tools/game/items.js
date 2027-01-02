import { abortError, failWith, withFailureCode } from './failures.js';
import { tossPitchFor } from './guards.js';
import { inventory } from './observation.js';
import { requireFunction, untilAbort } from './runtime.js';
import { coords, count, integer, name, number } from './schema.js';

export function createItems(ctx) {
    const {
        add,
        blockAt,
        body,
        bot,
        call,
        invCount,
        leaveBed,
        pathfinderModule,
        skills,
        sleepAbortable,
        withDeadline,
    } = ctx;
    add('inventory', 'Inspect your own inventory and equipped items.', {}, () => inventory(bot));
    add(
        'interact_block',
        'Right-click a visible block within ordinary reach with whatever you hold: press a lever or button, or use the held item on the block (a hoe on dirt or grass_block tills it into farmland, a bucket on water fills it, bone_meal on a crop). Says if the block changed. For doors and gates prefer door / go_through_door, which know whether it is open.',
        coords,
        call('interact', a => [a.x, a.y, a.z]),
        body,
    );
    add(
        'interact_entity',
        'Right-click a visible entity within ordinary reach.',
        { id: integer(0, Number.MAX_SAFE_INTEGER) },
        call('interactEntity', a => [a.id]),
        body,
    );
    add(
        'equip',
        'Equip an item you possess (hand empties your hand). No automatic armor management.',
        { item: name },
        call('equip', a => [a.item]),
        body,
    );
    add(
        'eat',
        'Eat or drink one named inventory item.',
        { item: name },
        (a, { bot: active, signal }) => {
            const foods = active.registry?.foodsByName;
            const drinkable = /potion|milk_bucket|honey_bottle|_stew|_soup/.test(a.item);
            if (foods && !foods[a.item] && !drinkable)
                throw withFailureCode(
                    new Error(
                        `${a.item} is not food. You can eat: ${
                            [
                                ...new Set(
                                    active.inventory
                                        .items()
                                        .filter(i => foods[i.name])
                                        .map(i => i.name),
                                ),
                            ].join(', ') || 'nothing you carry'
                        }.`,
                    ),
                    'validation',
                );
            return untilAbort(requireFunction(skills, 'consume')(active, a.item), signal);
        },
        body,
    );
    add(
        'use_item',
        'Hold and release the selected item for a finite duration.',
        { seconds: number(0.05, 5) },
        call('useItem', a => [a.seconds]),
        body,
    );
    add(
        'select_hotbar',
        'Select one of your nine hotbar slots.',
        { slot: integer(0, 8) },
        call('selectHotbar', a => [a.slot]),
        body,
    );
    add(
        'drop_item',
        'Drop items. Without `to`: tosses them a little in front of you and steps back so you do not pick them straight up again. With `to` (another agent or player name): walks next to them, tosses the items at them, and reports whether the items were picked up. Items can be picked up by anyone standing nearby.',
        { item: name, count, to: { type: 'string', minLength: 1, maxLength: 32 } },
        async (a, { bot: active, signal }) => {
            const have = invCount(active, a.item);
            if (!have) throw failWith('missing_item', `You carry no ${a.item}.`, {});
            const n = Math.min(a.count ?? have, have);
            let target = null;
            if (a.to) {
                const want = a.to.toLowerCase();
                const pl = Object.values(active.players ?? {}).find(
                    p => p?.username && p.username.toLowerCase() === want,
                );
                if (pl?.username === active.username)
                    throw failWith('validation', 'You cannot give items to yourself.', {});
                target = pl?.entity ?? null;
                if (!target)
                    throw failWith(
                        'not_found',
                        `${a.to} is not within view range. Ask them where they are, go there, then try again.`,
                        {},
                    );
                if (active.entity.position.distanceTo(target.position) > 1.8) {
                    const { Movements, goals } = await pathfinderModule();
                    const onAbort = () => {
                        try {
                            active.pathfinder.setGoal(null);
                            active.pathfinder.stop();
                        } catch {}
                    };
                    signal?.addEventListener('abort', onAbort, { once: true });
                    // They may be moving: walk in legs of up to 20s, each aimed at where they are now.
                    const until = Date.now() + 60000;
                    let lastErr = null;
                    try {
                        active.pathfinder.setMovements(new Movements(active));
                        while (Date.now() < until && active.entity.position.distanceTo(target.position) > 1.8) {
                            if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                            const legStart = Date.now();
                            lastErr = null;
                            try {
                                await withDeadline(
                                    active,
                                    active.pathfinder.goto(
                                        new goals.GoalNear(target.position.x, target.position.y, target.position.z, 1),
                                    ),
                                    Math.min(20000, until - Date.now()),
                                );
                            } catch (error) {
                                if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                                lastErr = error;
                            }
                            const was = target.position.clone?.() ?? target.position;
                            target = active.players?.[pl.username]?.entity ?? target;
                            // No route to someone standing still will not appear by asking again.
                            if (lastErr && Date.now() - legStart < 2000 && target.position.distanceTo(was) < 1) break;
                        }
                    } finally {
                        signal?.removeEventListener('abort', onAbort);
                    }
                    if (active.entity.position.distanceTo(target.position) > 1.8) {
                        const t = target.position,
                            me = active.entity.position;
                        throw failWith(
                            'no_path',
                            `Could not get next to ${a.to}: they are at ${Math.round(t.x)},${Math.round(t.y)},${Math.round(t.z)}, ${Math.round(me.distanceTo(t))} blocks from you${lastErr ? ` (${String(lastErr?.message ?? lastErr).slice(0, 60)})` : ''}. Nothing was dropped. Ask them to stay put or come to you, or put the items in a chest.`,
                            {},
                        );
                    }
                }
                const dx = target.position.x - active.entity.position.x,
                    dz = target.position.z - active.entity.position.z;
                const dy = target.position.y - active.entity.position.y,
                    dist = Math.hypot(dx, dz);
                const landAt = dy > 0.5 ? Math.max(dist, 0.9) : Math.min(Math.max(dist + 0.5, 1.7), 4);
                try {
                    await active.look(
                        Math.atan2(-dx, -dz),
                        tossPitchFor(landAt, dy > 0.5 ? dy : Math.min(dy, 0)),
                        true,
                    );
                } catch {}
            } else {
                const yaw = active.entity.yaw;
                try {
                    await active.look(yaw, -0.35, true);
                } catch {}
            }
            try {
                active.clearControlStates();
            } catch {}
            await sleepAbortable(300, signal);
            const dropAt = active.entity.position.clone?.() ?? active.entity.position;
            // The server says which item entities appeared and who picked each one up; with that, items of the
            // same kind lying nearby (a teammate's pile, say) are not mistaken for ours coming back.
            const spawned = new Set(),
                collected = new Set(),
                took = new Map();
            const onDrop = e => {
                if (e?.position?.distanceTo?.(dropAt) <= 4 && (e.getDroppedItem?.()?.name ?? a.item) === a.item)
                    spawned.add(e.id);
            };
            const onCollect = (collector, item) => {
                if (!item || !spawned.has(item.id) || collected.has(item.id)) return;
                collected.add(item.id);
                const who =
                    collector === active.entity || (collector?.id != null && collector.id === active.entity?.id)
                        ? active.username
                        : (collector?.username ?? collector?.displayName ?? collector?.name ?? 'something');
                took.set(who, (took.get(who) ?? 0) + (item.getDroppedItem?.()?.count ?? 1));
            };
            active.on?.('itemDrop', onDrop);
            active.on?.('playerCollect', onCollect);
            let tossed = 0,
                movedAway = 0,
                back = 0,
                lying = 0;
            const ours = () => Math.max(0, invCount(active, a.item) - (have - tossed));
            const backNow = () => (spawned.size ? (took.get(active.username) ?? 0) : ours());
            const onGround = () =>
                Object.values(active.entities ?? {}).filter(
                    e =>
                        e?.name === 'item' &&
                        e.position?.distanceTo?.(dropAt) <= 6 &&
                        (e.getDroppedItem?.()?.name ?? null) === a.item,
                ).length;
            try {
                for (const it of active.inventory.items().filter(i => i.name === a.item)) {
                    if (tossed >= n) break;
                    const c = Math.min(n - tossed, it.count);
                    await untilAbort(active.toss(it.type, null, c), signal);
                    tossed += c;
                }
                const t0 = Date.now();
                try {
                    active.setControlState('back', true);
                    await sleepAbortable(600, signal);
                } finally {
                    try {
                        active.setControlState('back', false);
                    } catch {}
                }
                movedAway =
                    Math.round(
                        Math.hypot(active.entity.position.x - dropAt.x, active.entity.position.z - dropAt.z) * 10,
                    ) / 10;
                while (Date.now() - t0 < 4000 && !signal?.aborted) {
                    if (backNow() > 0 || (spawned.size && collected.size >= spawned.size)) break;
                    if (Date.now() - t0 > 2500 && !onGround()) break;
                    await sleepAbortable(250, signal);
                }
                back = backNow();
                lying = onGround();
            } finally {
                active.removeListener?.('itemDrop', onDrop);
                active.removeListener?.('playerCollect', onCollect);
            }
            const others = [...took].filter(([who]) => who !== active.username);
            const out = { dropped: tossed, item: a.item };
            if (a.to) out.to = a.to;
            if (back) out.pickedBackUp = back;
            if (others.length) out.pickedUpBy = Object.fromEntries(others);
            if (a.to) {
                const them = active.players?.[target?.username ?? '']?.entity ?? target;
                const gap = them ? Math.round(them.position.distanceTo(active.entity.position) * 10) / 10 : null;
                const theirName = target?.username ?? a.to;
                const byThem = took.get(theirName) ?? 0;
                const byOthers = others.filter(([who]) => who !== theirName);
                out.status = byThem
                    ? `${byThem} picked up by ${theirName}`
                    : back
                      ? `${back} came back to you: you were still within reach of the items when they became collectable (you only got ${movedAway} blocks away; ${a.to} was ${gap} blocks from you). Whoever is in reach first gets them. Try from a spot with room to step back, or drop them without \`to\` and walk off so ${a.to} can collect them.`
                      : byOthers.length
                        ? `picked up by ${byOthers.map(([who, c]) => `${who} (${c})`).join(', ')}, not ${a.to}`
                        : lying
                          ? `${tossed} still on the ground near ${a.to}; they can walk over it to pick it up`
                          : spawned.size
                            ? `no longer on the ground where they fell; no pickup by ${a.to} was seen`
                            : `picked up (${a.to} was the nearest player)`;
            } else {
                if (back) out.note = `${back} landed back in your inventory`;
                // Dropped items sit on the ground until someone walks over them; say where, and who is how far
                // from them, so "dropped" is not read as "handed over".
                if (lying) {
                    out.lyingNear = { x: Math.round(dropAt.x), y: Math.round(dropAt.y), z: Math.round(dropAt.z) };
                    const others = Object.values(active.players ?? {})
                        .filter(p => p?.entity && p.username !== active.username)
                        .map(p => ({
                            name: p.username,
                            distance: Math.round(p.entity.position.distanceTo(dropAt) * 10) / 10,
                        }))
                        .filter(p => p.distance <= 16)
                        .sort((p, q) => p.distance - q.distance)
                        .slice(0, 3);
                    if (others.length) out.playersNearTheItems = others;
                }
            }
            return out;
        },
        { ...body, required: ['item'] },
    );
    add(
        'sleep',
        'Sleep in a visible bed within reach. Ordinary server sleep rules still apply.',
        coords,
        async (a, { bot: active, signal }) => {
            if (active.isSleeping)
                return {
                    sleeping: true,
                    note: 'Already in bed. Night passes once enough of the players online are asleep. Any other action gets you out of bed first.',
                };
            await untilAbort(active.sleep(blockAt(active, a, 3)), signal);
            return { sleeping: active.isSleeping };
        },
        body,
    );
    add(
        'wake',
        'Get out of bed.',
        {},
        async () => {
            if (!bot.isSleeping) return { awake: true, note: 'already awake' };
            await leaveBed(bot);
            return { awake: !bot.isSleeping };
        },
        body,
    );
}
