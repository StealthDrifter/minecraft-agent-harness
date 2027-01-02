import { abortError, failWith } from './failures.js';
import { requireFunction } from './runtime.js';
import { integer, number } from './schema.js';

function targetHere(a, active) {
    const e = active?.entities?.[a.id];
    if (!e || e.isValid === false)
        throw failWith('not_found', `Entity ${a.id} is not here (gone, killed or despawned).`);
}

// Checked before the call can cancel a running reflex: a fight that would stop at once for low health
// must not first throw away a run that is under way.
function fightCanStart(a, active) {
    targetHere(a, active);
    const stopAt = a.stop_at_health ?? 6;
    const h = active?.health;
    if (stopAt > 0 && h > 0 && h <= stopAt)
        throw failWith(
            'low_health',
            `Your health is ${Math.round(h * 10) / 10}, at or below stop_at_health ${stopAt}, so no fight was started and anything you were already doing was left running. Pass stop_at_health 0 to fight anyway.`,
            { health: Math.round(h * 10) / 10, stopAtHealth: stopAt },
        );
}

export function createCombat(ctx) {
    const { add, body, pathfinderModule, peers, perception, r2, sleepAbortable } = ctx; // ctx.tower etc. are read when used
    // Line of sight does not depend on where you face, so a target out of sight is refused before the call
    // can cancel a reflex (a skeleton shooting from behind leaves, say).
    const attackCanStart = (a, active) => {
        fightCanStart(a, active);
        const e = active.entities[a.id];
        // Something within a few blocks can be hitting you around a corner or through leaves that block the
        // sight line (r163: a zombie at 1.75 blocks was refused); let the fight start and its own checks decide.
        const close = e?.position && active.entity?.position && e.position.distanceTo(active.entity.position) <= 4;
        if (e !== active.entity && !close && !requireFunction(perception, 'isEntityVisible')(active, e, 24))
            throw failWith(
                'not_visible_or_range',
                `Entity ${a.id} is not visible within 24 blocks; get closer or look around first. Anything you were already doing was left running.`,
            );
    };
    add(
        'attack',
        'Fight a visible entity: chases it, aims and swings when in reach, respecting weapon cooldown. Stops when it dies, after `swings` swings, after `seconds` (default 20, max 60), if you lose sight of it for 3s, if chasing takes you more than `max_distance` blocks (default 16) from where you started. When your health falls to `stop_at_health` (default 6; 0 = fight on regardless) it stops and hands the decision back to you (stoppedBecause low_health), and earlier once you are losing: you have lost 6 or more health and a larger share of yours than it has of its own (stoppedBecause losing); it never flees on its own, so call flee if you want out. Hits from this target or other hostile mobs do not stop the fight (the others are listed in alsoHitBy), unless others are hitting you too and your health is 10 or less (stoppedBecause outnumbered); a hit from a player or anything else not hostile, or fire/fall/drowning damage, stops it so you can decide. chase=false: hold your ground and only swing when it is in reach. Equip a weapon first for more damage. Only creatures (mobs, animals, players) can be attacked; another player only when you also pass player=<their username>, and teammates only with teammate=true as well.',
        {
            id: integer(0, Number.MAX_SAFE_INTEGER),
            swings: integer(1, 100),
            seconds: number(1, 60),
            chase: { type: 'boolean' },
            max_distance: integer(2, 64),
            until_dead: { type: 'boolean' },
            stop_at_health: number(0, 19),
            teammate: { type: 'boolean' },
            player: { type: 'string', maxLength: 40 },
        },
        async (a, { bot: active, signal }) => {
            const maxSwings = a.swings ?? (a.until_dead === false ? 1 : Infinity);
            const stopAt = a.stop_at_health ?? 6;
            const chase = a.chase !== false,
                maxDist = a.max_distance ?? 16;
            const until = Date.now() + (a.seconds ?? 20) * 1000;
            const start = active.entities[a.id];
            targetHere(a, active);
            if (start === active.entity || a.id === active.entity?.id)
                throw failWith('validation', `Entity ${a.id} is you.`);
            // Hitting an item, orb, arrow or vehicle gets you kicked from the server.
            if (start.type !== 'player' && ['other', 'projectile', 'orb', 'object', 'global'].includes(start.type))
                throw failWith(
                    'validation',
                    `Entity ${a.id} is a ${start.name ?? 'thing'}, not a creature; attack only hits mobs, animals and players.`,
                );
            const mate =
                start.type === 'player' &&
                (peers ?? []).find(p => p.toLowerCase() === String(start.username ?? '').toLowerCase());
            if (mate && a.teammate !== true)
                throw failWith(
                    'validation',
                    `${mate} is your teammate, not prey or a threat. attack refuses teammates unless you pass teammate=true.`,
                );
            // An id copied from an older observation can name a player instead of the mob meant;
            // a player is hit only when the call names them too.
            const username = String(start.username ?? '');
            if (start.type === 'player' && username.toLowerCase() !== String(a.player ?? '').toLowerCase())
                throw failWith(
                    'validation',
                    `Entity ${a.id} is the player ${username || 'unknown'}, not a mob. attack hits a player only when you also pass player="${username}".`,
                );
            // Within a few blocks a target counts as in view even when every sight line is blocked (a corner,
            // leaves): it can hit you from there and the server takes a hit back by reach, not sight.
            const vis = e =>
                e.position.distanceTo(active.entity.position) <= 4 ||
                requireFunction(perception, 'isEntityVisible')(active, e, 24);
            const face = async e => {
                if (e.position.distanceTo(active.entity.position) <= 24)
                    await active.lookAt(e.position.offset(0, (e.height ?? 1.8) * 0.6, 0), true);
            };
            if (!vis(start)) await face(start);
            if (!vis(start))
                throw failWith(
                    'not_visible_or_range',
                    `Entity ${a.id} is not visible within 24 blocks; get closer or look around first.`,
                );
            const label = start.username ?? start.displayName ?? start.name ?? 'target';
            const origin = active.entity.position.offset(0, 0, 0);
            const { goals, Movements } = await pathfinderModule();
            const stopPath = () => {
                try {
                    active.pathfinder.setGoal(null);
                } catch {}
            };
            signal?.addEventListener('abort', stopPath, { once: true });
            let swings = 0,
                landed = 0,
                died = false,
                lastStrike = 0,
                lastSeen = Date.now(),
                following = false,
                outcome = null;
            const onHurt = e => {
                if (e?.id === a.id) landed++;
            };
            const onDead = e => {
                if (e?.id === a.id) died = true;
            };
            active.on?.('entityHurt', onHurt);
            active.on?.('entityDead', onDead);
            active.pi_attackTargetId = a.id;
            active.pi_attackStop = null;
            active.pi_attackAlsoHitBy = null;
            // Health at the start, for telling a fight you are losing (r178: a bare-handed fight with a zombie
            // ran from 20 to 5.5 health while it went from 20 to 9.7, and the agent died running at 5.5).
            const hpOf = e => (e ? (e.health ?? e.metadata?.[9]) : null);
            const myStart = active.health;
            const foeStart = hpOf(start);
            try {
                while (!signal?.aborted && Date.now() < until) {
                    if (active.pi_attackStop) {
                        outcome = active.pi_attackStop;
                        break;
                    }
                    const e = active.entities[a.id];
                    if (!e || e.isValid === false) {
                        outcome = died || swings ? 'killed' : 'gone';
                        break;
                    }
                    if (swings >= maxSwings) {
                        outcome = 'swings';
                        break;
                    }
                    if (stopAt > 0 && active.health <= stopAt && active.health > 0) {
                        outcome = 'low_health';
                        break;
                    }
                    // Hit by others as well and down to half health: the fight is two against one (r195: a second
                    // zombie took Ada from 7.5 to death while she kept swinging at the first).
                    if (
                        stopAt > 0 &&
                        active.pi_attackAlsoHitBy?.size &&
                        active.health < myStart &&
                        active.health <= 10 &&
                        active.health > 0
                    ) {
                        outcome = 'outnumbered';
                        break;
                    }
                    const foeNow = hpOf(e);
                    if (
                        stopAt > 0 &&
                        typeof foeStart === 'number' &&
                        foeStart > 0 &&
                        typeof foeNow === 'number' &&
                        myStart - active.health >= 6 &&
                        (myStart - active.health) / myStart > (foeStart - foeNow) / foeStart
                    ) {
                        outcome = 'losing';
                        break;
                    }
                    let seen = vis(e);
                    if (!seen) {
                        await face(e);
                        seen = vis(e);
                    }
                    if (seen) lastSeen = Date.now();
                    else if (Date.now() - lastSeen > 3000) {
                        outcome = 'lost_sight';
                        break;
                    }
                    if (chase && active.entity.position.distanceTo(origin) > maxDist) {
                        outcome = 'too_far';
                        break;
                    }
                    const eye = active.entity.position.offset(0, active.entity.height ?? 1.62, 0);
                    const aim = e.position.offset(0, (e.height ?? 1.8) * 0.6, 0);
                    const dist = eye.distanceTo(aim);
                    if (dist > 3.0) {
                        if (chase && !following) {
                            active.pathfinder.setMovements(new Movements(active));
                            active.pathfinder.setGoal(new goals.GoalFollow(e, 1.5), true);
                            following = true;
                        }
                    } else {
                        if (following) {
                            stopPath();
                            following = false;
                        }
                        await active.lookAt(aim, true);
                        if (Date.now() - lastStrike >= 625 && seen) {
                            await requireFunction(active, 'attack')(e);
                            swings++;
                            lastStrike = Date.now();
                        }
                    }
                    await sleepAbortable(50, signal);
                }
            } finally {
                stopPath();
                signal?.removeEventListener('abort', stopPath);
                active.removeListener?.('entityHurt', onHurt);
                active.removeListener?.('entityDead', onDead);
                active.pi_attackTargetId = null;
                active.pi_attackStop = null;
            }
            const alsoHitBy = [...(active.pi_attackAlsoHitBy ?? [])];
            active.pi_attackAlsoHitBy = null;
            if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
            const e = active.entities[a.id];
            const alive = e && e.isValid !== false;
            const hp = alive ? (e.health ?? e.metadata?.[9]) : null;
            if (died || hp === 0) outcome = 'killed';
            const result = {
                target: label,
                id: a.id,
                swings,
                landed,
                targetDied: died || outcome === 'killed',
                stoppedBecause: outcome ?? 'timeout',
                ...(alsoHitBy.length ? { alsoHitBy } : {}),
                ...(alive
                    ? {
                          distanceNow: r2(active.entity.position.distanceTo(e.position)),
                          ...(typeof hp === 'number' ? { targetHealth: r2(hp) } : {}),
                      }
                    : {}),
                yourHealth: active.health,
            };
            if (!swings && outcome !== 'gone')
                result.note =
                    outcome === 'lost_sight'
                        ? 'never got within reach before losing sight of it'
                        : 'never got within reach (no path, it outran you, or chase=false and it stayed away)';
            active.emit?.('pi_tool_result', 'attack', result);
            return result;
        },
        { ...body, required: ['id'], precheck: attackCanStart },
    );
    add(
        'flee',
        'Run away from hostiles: sprints along a walkable route (no digging) that keeps away from every hostile within reach, re-planning about twice a second as they move or new ones appear, until you are `distance` blocks (default 16) from all of them (at least 24 from shooters such as skeletons, and 42 from zombies, which keep chasing that far) or `seconds` pass (default 30). In a narrow passage with an attacker close behind, or when no route leads away, it blocks the passage between you and the attacker with a block from your inventory (`wall`, default true); when pinned, walled off from one with others still close, or out of time with mobs (none that shoot) still chasing within 24 blocks, it climbs three blocks on blocks from your inventory, out of reach of mobs on the ground (pillared); break the blocks under you to come down. With too few blocks to climb on it digs three down into plain ground and seals the opening with what the digging gave (dugIn); return_to_surface gets you out. Omit id to flee whatever last hurt you, or the nearest hostile. Reports how far you got, whether you are safe, whether you walled off the passage, or that you are cornered (it gives up within a couple of seconds when pinned, so you can fight).',
        {
            id: integer(0, Number.MAX_SAFE_INTEGER),
            distance: integer(4, 48),
            seconds: number(1, 60),
            wall: { type: 'boolean' },
        },
        async (a, { bot: active, signal }) => {
            const live = i => {
                const e = i != null ? active.entities?.[i] : null;
                return e && e.isValid !== false && e !== active.entity && e.position ? e : null;
            };
            const hostile = e =>
                e &&
                e !== active.entity &&
                e.isValid !== false &&
                e.position &&
                (e.type === 'hostile' || e.kind === 'Hostile mobs');
            const me = () => active.entity.position;
            const hostilesWithin = r =>
                Object.values(active.entities ?? {})
                    .filter(e => hostile(e) && e.position.distanceTo(me()) <= r)
                    .sort((p, q) => p.position.distanceTo(me()) - q.position.distanceTo(me()));
            let target = live(a.id),
                note;
            if (!target) {
                target = live(active.pi_lastAttacker) ?? hostilesWithin(16)[0] ?? null;
                if (target && a.id != null)
                    note = `entity ${a.id} is gone (killed, despawned or exploded); fleeing ${target.name ?? 'the nearest threat'} ${target.id} instead`;
            }
            if (!target)
                throw failWith(
                    'not_found',
                    a.id != null
                        ? `Entity ${a.id} is gone and no hostile is within 16 blocks; nothing to flee from.`
                        : 'Nothing has hurt you recently and no hostile is within 16 blocks; give the id of the entity to flee from.',
                );
            const dist = a.distance ?? 16,
                until = Date.now() + (a.seconds ?? 30) * 1000,
                wall = a.wall !== false;
            const threats = () => {
                const t = live(target.id);
                const hs = hostilesWithin(Math.max(dist, 42) + 8);
                return t && !hs.includes(t) ? [t, ...hs] : hs;
            };
            const nearest = ts => ts.reduce((m, t) => Math.min(m, t.position.distanceTo(me())), Infinity);
            // Shooters hit from well beyond melee range: being `distance` away from a skeleton is not safe.
            const RANGED = /^(skeleton|stray|bogged|pillager|witch|blaze|ghast|breeze)$/;
            // Zombies keep chasing a player they have seen out to their follow range: 35 blocks plus a
            // random spawn bonus of up to about 11%. In r103 a zombie left 36.5 blocks behind still
            // caught up with an agent standing still, so being `distance` away only buys a few seconds.
            const TRACKERS = /^(zombie|husk|drowned|zombie_villager)$/;
            const need = t =>
                RANGED.test(t.name ?? '')
                    ? Math.max(dist, 24)
                    : TRACKERS.test(t.name ?? '')
                      ? Math.max(dist, 42)
                      : dist;
            const clearOf = ts => ts.every(t => t.position.distanceTo(me()) >= need(t));
            const before = target.position.distanceTo(me());
            const seen = new Set();
            const { goals, Movements } = await pathfinderModule();
            const Base = goals.Goal ?? class {};
            class GoalAway extends Base {
                constructor(points) {
                    super();
                    this.points = points;
                }
                heuristic(n) {
                    let h = 0;
                    for (const p of this.points) h += Math.max(0, p.need - Math.hypot(n.x - p.x, n.y - p.y, n.z - p.z));
                    return h;
                }
                isEnd(n) {
                    return this.points.every(p => Math.hypot(n.x - p.x, n.y - p.y, n.z - p.z) >= p.need + 4);
                }
                hasChanged() {
                    return false;
                }
                isValid() {
                    return true;
                }
            }
            let mv = null;
            try {
                mv = new Movements(active);
                mv.canDig = false;
                mv.allowSprinting = true;
                mv.pi_sprint = true;
                active.pi_terrainGuard?.(mv);
                active.pathfinder.setMovements(mv);
            } catch {}
            const stopPath = () => {
                try {
                    active.pathfinder.setGoal(null);
                } catch {}
            };
            signal?.addEventListener('abort', stopPath, { once: true });
            let noPath = false;
            const onPath = r => {
                noPath =
                    r?.status === 'noPath' || (r?.status !== 'success' && r?.status !== 'partial' && !r?.path?.length);
            };
            active.on?.('path_update', onPath);
            // Progress notes for the telemetry, so a flee that ends in death still shows what it was doing.
            const t0 = Date.now();
            const phase = (what, extra = {}) =>
                active.emit?.('pi_tool_result', 'flee_phase', {
                    what,
                    atMs: Date.now() - t0,
                    health: Math.round((active.health ?? 0) * 10) / 10,
                    ...extra,
                });
            // Melee hits taken while running: a mob that keeps landing them is keeping pace.
            const meleeHits = [];
            const onHit = h => {
                phase('hit', { by: h?.by, distance: h?.distance });
                const by = active.entities?.[h?.id];
                if (h?.id != null && !RANGED.test(by?.name ?? '') && (h.distance ?? 99) <= 4.5)
                    meleeHits.push(Date.now());
            };
            active.on?.('pi_hit', onHit);
            const open = (x, y, z) => {
                const b = active.blockAt?.(new (me().constructor)(x, y, z));
                return (
                    b &&
                    (b.boundingBox === 'empty' ||
                        /^(air|cave_air|void_air|water|short_grass|tall_grass|fern|snow)$/.test(b.name))
                );
            };
            const solid = (x, y, z) => {
                const b = active.blockAt?.(new (me().constructor)(x, y, z));
                return b && b.boundingBox === 'block';
            };
            const exits = () => {
                const f = me().floored();
                return [
                    [1, 0],
                    [-1, 0],
                    [0, 1],
                    [0, -1],
                ].filter(([dx, dz]) => open(f.x + dx, f.y, f.z + dz) && open(f.x + dx, f.y + 1, f.z + dz)).length;
            };
            const WALL_BLOCKS = [
                'cobblestone',
                'cobbled_deepslate',
                'dirt',
                'netherrack',
                'stone',
                'deepslate',
                'andesite',
                'diorite',
                'granite',
                'tuff',
                'blackstone',
                'oak_planks',
                'spruce_planks',
                'birch_planks',
                'sand',
                'gravel',
            ];
            const wallOff = async t => {
                // Any log or planks will do as well as the listed rubble: they are what agents carry most.
                const wallable = n => WALL_BLOCKS.includes(n) || /_(log|planks|wood)$/.test(n);
                const items = active.inventory?.items?.() ?? [];
                const item = items.find(i => WALL_BLOCKS.includes(i.name)) ?? items.find(i => wallable(i.name));
                if (!item) return { ok: false, why: 'no blocks to wall with' };
                const f = me().floored();
                const dx = t.position.x - me().x,
                    dz = t.position.z - me().z;
                const [sx, sz] = Math.abs(dx) >= Math.abs(dz) ? [Math.sign(dx) || 1, 0] : [0, Math.sign(dz) || 1];
                const cx = f.x + sx,
                    cz = f.z + sz;
                const occupied = (x, y, z) =>
                    Object.values(active.entities ?? {}).some(
                        e =>
                            e !== active.entity &&
                            e.position &&
                            Math.abs(e.position.x - (x + 0.5)) < 0.85 &&
                            Math.abs(e.position.z - (z + 0.5)) < 0.85 &&
                            e.position.y > y - 2 &&
                            e.position.y < y + 1,
                    );
                const beyond = () => {
                    const tl = live(t.id) ?? t;
                    return sx ? (tl.position.x - (cx + 0.5)) * sx > 0.4 : (tl.position.z - (cz + 0.5)) * sz > 0.4;
                };
                if (occupied(cx, f.y, cz) || !beyond())
                    return { ok: false, why: 'the attacker is standing in the gap' };
                const placed = [];
                stopPath();
                stoppedForWall = true;
                try {
                    await active.equip?.(item, 'hand');
                } catch {}
                for (const y of [f.y, f.y + 1]) {
                    if (!open(cx, y, cz)) continue;
                    const V = me().constructor;
                    const refs = [
                        [0, -1, 0],
                        [0, 1, 0],
                        [sx, 0, sz],
                        [sz, 0, sx],
                        [-sz, 0, -sx],
                    ];
                    let done = false;
                    for (const [rx, ry, rz] of refs) {
                        if (
                            !solid(cx + rx, y + ry, cz + rz) &&
                            !placed.some(p => p.x === cx + rx && p.y === y + ry && p.z === cz + rz)
                        )
                            continue;
                        const ref = active.blockAt(new V(cx + rx, y + ry, cz + rz));
                        try {
                            await active.placeBlock(ref, new V(-rx, -ry, -rz));
                            placed.push({ x: cx, y, z: cz });
                            done = true;
                            break;
                        } catch {}
                    }
                    if (!done) break;
                }
                const sealedNow = placed.some(c => c.y === f.y) && solid(cx, f.y, cz) && beyond();
                if (placed.length && !sealedNow)
                    return { ok: false, why: 'the attacker got into the gap before it closed' };
                return placed.length
                    ? { ok: true, placed, block: item.name }
                    : { ok: false, why: 'could not place a block there' };
            };
            const pillarUp = async () => {
                const { tower, scaffoldName, passable } = ctx;
                if (![tower, scaffoldName, passable].every(f => typeof f === 'function'))
                    return { ok: false, why: 'no way to build up here' };
                const name = scaffoldName(active);
                const have = (active.inventory?.items?.() ?? [])
                    .filter(i => i.name === name)
                    .reduce((n, i) => n + i.count, 0);
                if (!name || have < 3) return { ok: false, why: 'fewer than 3 blocks to stand on' };
                const p = me();
                const fx = Math.floor(p.x),
                    fy = Math.floor(p.y + 0.01),
                    fz = Math.floor(p.z);
                const V = p.constructor;
                for (const dy of [2, 3, 4]) {
                    const above = active.blockAt?.(new V(fx, fy + dy, fz));
                    if (passable(above)) continue;
                    // Under a tree: leaves break in a moment, as a player would punch through them.
                    if (/_leaves$/.test(above?.name ?? '') && typeof active.dig === 'function') {
                        await active.dig(above, true);
                        continue;
                    }
                    return { ok: false, why: 'no head room above' };
                }
                const cells = [];
                await tower(active, { stand: { x: fx, y: fy, z: fz }, height: 3, scaffold: name }, signal, cells);
                return { ok: true, height: cells.length, standingAt: { x: fx, y: fy + 3, z: fz }, block: name };
            };
            let stoppedForWall = false,
                cornerSince = 0;
            let lastPts = null,
                lastIds = '',
                lastSet = 0,
                best = nearest(threats()),
                lastGain = Date.now(),
                walled = null,
                cornered = false,
                stoppedBecause = null,
                wallNote;
            try {
                while (true) {
                    if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                    const ts = threats();
                    ts.forEach(t => seen.add(t.id));
                    const m = nearest(ts);
                    if (clearOf(ts)) break;
                    if (Date.now() >= until) {
                        stoppedBecause = 'time limit';
                        break;
                    }
                    if (m > best + 0.5) {
                        best = m;
                        lastGain = Date.now();
                        cornerSince = 0;
                    }
                    const close = ts.find(t => t.position.distanceTo(me()) <= 3.5);
                    // Two or more at arm's length and no ground gained for a second: surrounded; climb at once
                    // rather than spend the seconds each failed route and wall costs in hits.
                    const crowd = ts.filter(t => t.position.distanceTo(me()) <= 2.5 && !RANGED.test(t.name ?? ''));
                    if (wall && crowd.length >= 2 && Date.now() - lastGain > 1000) {
                        cornered = true;
                        wallNote = `surrounded by ${crowd.length} at arm's length`;
                        stoppedBecause = 'cornered';
                        break;
                    }
                    // Hits in the first 2 s come before the sprint gets going and say nothing about pace (r194: flee
                    // gave up at 1.5 s and the agent stood and died).
                    if (wall && meleeHits.filter(t => t - t0 > 2000 && Date.now() - t < 5000).length >= 2) {
                        cornered = true;
                        wallNote = 'still being hit while running: it keeps pace';
                        stoppedBecause = 'cornered';
                        break;
                    }
                    const stuck = noPath || Date.now() - lastGain > 2500;
                    if (wall && close && exits() <= 2) {
                        stoppedForWall = false;
                        const r = await wallOff(close);
                        phase('wall', { ok: r.ok, why: r.why });
                        if (r.ok) {
                            walled = {
                                block: r.block,
                                cells: r.placed,
                                against: close.name ?? close.username ?? 'hostile',
                                id: close.id,
                            };
                            stoppedBecause = 'walled off';
                            break;
                        }
                        wallNote = r.why;
                        if (stuck) {
                            cornered = true;
                            cornerSince ||= Date.now();
                        }
                        if (stoppedForWall) lastPts = null;
                    } else if (stuck && close) {
                        cornered = true;
                        cornerSince ||= Date.now();
                    }
                    if (cornerSince && Date.now() - cornerSince > 1500) {
                        stoppedBecause = 'cornered';
                        break;
                    }
                    const pts = ts.map(t => ({ x: t.position.x, y: t.position.y, z: t.position.z, need: need(t) }));
                    const ids = ts
                        .map(t => t.id)
                        .sort()
                        .join(',');
                    const idle = typeof active.pathfinder?.isMoving === 'function' && !active.pathfinder.isMoving();
                    if (!lastPts || ids !== lastIds || idle || Date.now() - lastSet > 2000) {
                        noPath = false;
                        try {
                            active.pathfinder.setGoal(new GoalAway(pts), false);
                        } catch {}
                        lastPts = pts;
                        lastIds = ids;
                        lastSet = Date.now();
                    }
                    await sleepAbortable(250, signal);
                }
            } finally {
                stopPath();
                signal?.removeEventListener('abort', stopPath);
                active.removeListener?.('path_update', onPath);
                active.removeListener?.('pi_hit', onHit);
            }
            // Pinned, or walled off from one attacker with others still at arm's length: climb three blocks on
            // blocks from the inventory, where a mob on the ground cannot reach you (as a player would). Three high:
            // a zombie jumping at you from the ground still reached one standing two up (probe r170).
            phase('stopped', { because: stoppedBecause, note: wallNote ?? null, nearest: r2(nearest(threats())) });
            let pillar = null;
            const stillClose = threats().filter(
                t => t.id !== walled?.id && t.position.distanceTo(me()) <= 3.5 && !RANGED.test(t.name ?? ''),
            );
            // Out of time with mobs still chasing and none that shoot: the same climb, rather than stand and wait.
            const left = threats();
            const chasedStill =
                stoppedBecause === 'time limit' &&
                left.some(t => t.position.distanceTo(me()) <= 24) &&
                !left.some(t => RANGED.test(t.name ?? '') && t.position.distanceTo(me()) <= 24);
            if (
                wall &&
                !signal?.aborted &&
                (stoppedBecause === 'cornered' || (walled && stillClose.length) || chasedStill)
            )
                pillar = await pillarUp().catch(error => ({ ok: false, why: String(error?.message ?? error) }));
            if (pillar) phase('climb', { ok: pillar.ok, why: pillar.why ?? null });
            // Nothing to climb on (often just after dying): dig in instead, as a player would, sealing the top with
            // what the digging gave (8 of 51 flees in r177-r188 failed to climb for want of blocks).
            let dugIn = null;
            if (pillar && !pillar.ok && /fewer than 3 blocks/.test(pillar.why ?? '') && ctx.digIn && !signal?.aborted)
                dugIn = await ctx
                    .digIn(active, signal, { sealFromDrops: true })
                    .catch(error => ({ sheltered: false, why: String(error?.message ?? error).slice(0, 200) }));
            if (dugIn) phase('dig', { ok: Boolean(dugIn.sheltered), why: dugIn.why ?? null });
            const ts = threats();
            const now = nearest(ts);
            const t = live(target.id);
            const result = {
                fledFrom: target.username ?? target.displayName ?? target.name ?? 'unknown',
                id: target.id,
                distanceBefore: r2(before),
                distanceNow: t ? r2(t.position.distanceTo(me())) : 'target gone',
                nearestHostile: Number.isFinite(now) ? r2(now) : 'none nearby',
                safe:
                    clearOf(ts) ||
                    Boolean(pillar?.ok) ||
                    Boolean(dugIn?.sheltered) ||
                    (Boolean(walled) && !stillClose.length),
                ...(pillar?.ok
                    ? { pillared: { height: pillar.height, standingAt: pillar.standingAt, block: pillar.block } }
                    : pillar
                      ? { pillarFailed: pillar.why }
                      : {}),
                ...(dugIn?.sheltered
                    ? { dugIn: { at: dugIn.at, seal: dugIn.seal, sealedWith: dugIn.sealedWith } }
                    : dugIn
                      ? { dugInFailed: dugIn.why }
                      : {}),
                ...(seen.size > 1 ? { alsoAvoided: seen.size - 1 } : {}),
                ...(walled ? { walled } : {}),
                ...(cornered && !walled
                    ? { cornered: true, reason: wallNote ?? 'no route leads away and the passage could not be blocked' }
                    : {}),
                ...(note ? { note } : {}),
                ...(stoppedBecause && stoppedBecause !== 'walled off' && stoppedBecause !== 'cornered'
                    ? { stoppedBecause }
                    : {}),
            };
            active.emit?.('pi_tool_result', 'flee', result);
            return result;
        },
        { ...body, required: [] },
    );
}
