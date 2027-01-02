import { abortError, failWith, unknownName } from './failures.js';
import { NATURAL_TERRAIN, SAFE_DROP, fmtDrop, guardBuiltBlocks, openDropBelow } from './guards.js';
import { gatherSkips, posKey, requireFunction, settleInventory, untilAbort } from './runtime.js';
import { coords, count, integer, name, object } from './schema.js';

// What to dig for a requested name: the block itself if it is one, plus the natural blocks that drop it
// (stone for cobblestone, grass_block for dirt, coal_ore for coal, gravel for flint).
export function gatherTypes(registry, wanted) {
    if (!registry?.blocksByName) return [wanted];
    const own = registry.blocksByName[wanted] ? [wanted] : [];
    const itemId = registry.itemsByName?.[wanted]?.id;
    const droppers =
        itemId == null
            ? []
            : (registry.blocksArray ?? [])
                  .filter(
                      b =>
                          (b.drops ?? []).includes(itemId) &&
                          NATURAL_TERRAIN.test(b.name) &&
                          !/^(farmland|dirt_path)$/.test(b.name),
                  )
                  .map(b => b.name);
    const byChance = itemId == null ? [] : chanceDroppers(registry, wanted);
    return [...new Set([...own, ...droppers, ...byChance])];
}

// Drops the game hands out only some of the time are missing from the block data (short_grass lists
// no drops at all), so grass would never count as a source of seeds. These are the natural blocks
// that drop an item by chance in vanilla, often enough to be worth gathering (not sticks or apples
// from leaves).
function chanceDroppers(registry, wanted) {
    const names = (registry?.blocksArray ?? []).map(b => b.name);
    if (wanted === 'wheat_seeds') return ['short_grass', 'tall_grass', 'large_fern'].filter(n => names.includes(n));
    if (wanted === 'sweet_berries') return names.filter(n => n === 'sweet_berry_bush');
    const sapling = /^(.+)_sapling$/.exec(wanted)?.[1];
    if (sapling) return names.filter(n => n === `${sapling}_leaves`);
    return [];
}

// Where to stand to mine a block. GoalLookAtBlock wants a ray from your eyes to hit one of the
// block's faces, and rays pass through blocks with no collision shape (short_grass, flowers, crops,
// saplings, torches), so for those it searches until it gives up. Standing within 2 blocks of them
// is enough: they can be broken from there.
// Trees and plants: natural unless an agent placed them (the built registry records every placement).
// break_area clears them like gather does; go_to and place still never dig through logs.
export const TREES_AND_PLANTS =
    /^(.*_log|.*_wood|.*_stem|leaf_litter|.*_sapling|.*_mushroom|sweet_berry_bush|bush|firefly_bush|.*dry_grass|pink_petals|wildflowers|dandelion|poppy|.*_tulip|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|allium|blue_orchid|cactus|bamboo|pumpkin|melon)$/;

export function lookAtGoal(goals, block, world) {
    const p = block.position;
    if (block.boundingBox === 'empty') return new goals.GoalNear(p.x, p.y, p.z, 2);
    return new goals.GoalLookAtBlock(p, world, { reach: 4 });
}

// Message when none of the blocks can drop anything with what you carry (stone without a pickaxe),
// naming the tools that would; null when one of them needs no tool or you have a fitting one.
export function toolShortfall(active, blockNames) {
    const reg = active.registry;
    const defs = blockNames.map(n => reg?.blocksByName?.[n]).filter(Boolean);
    if (!defs.length || defs.some(d => !d.harvestTools)) return null;
    const carried = new Set((active.inventory?.items?.() ?? []).map(i => i.name));
    const ids = new Set(defs.flatMap(d => Object.keys(d.harvestTools).map(Number)));
    const tools = [...ids]
        .sort((p, q) => p - q)
        .map(id => reg.items?.[id]?.name)
        .filter(Boolean);
    if (!tools.length || tools.some(t => carried.has(t))) return null;
    return `${defs.map(d => d.name).join(' / ')} only drops anything when mined with ${tools.slice(0, 2).join(' or ')}${tools.length > 2 ? ' (or a better pickaxe-tier tool)' : ''}, and you carry none.${recipeLine(active, tools[0])}`;
}

// What one craft of an item takes, set against what you carry, using the recipe variant you are
// closest to having (e.g. birch_planks if that is the wood you hold).
function recipeLine(active, itemName) {
    const reg = active.registry;
    const id = reg?.itemsByName?.[itemName]?.id;
    let recipes = [];
    try {
        recipes = (id != null && active.recipesAll?.(id, null, true)) || [];
    } catch {}
    if (!recipes.length) return '';
    const have = n =>
        (active.inventory?.items?.() ?? []).filter(i => i.name === n).reduce((sum, i) => sum + i.count, 0);
    const needs = r =>
        (r.delta ?? []).filter(d => d.count < 0).map(d => ({ name: reg.items?.[d.id]?.name, n: -d.count }));
    const score = r => needs(r).reduce((sum, x) => sum + Math.min(have(x.name), x.n), 0);
    const best = recipes.slice().sort((p, q) => score(q) - score(p))[0];
    const parts = needs(best).filter(x => x.name);
    if (!parts.length) return '';
    return ` One ${itemName} takes ${parts.map(x => `${x.n} ${x.name} (you have ${have(x.name)})`).join(' + ')}${best.requiresTable ? ', crafted at a crafting table' : ''}.`;
}

// Walks while mining place nothing: a pathfinder pillar or bridge would be left standing in the world.
// Reaching a log high up goes through climbToward, which takes its scaffold back down.
export function noPlacing(movements) {
    movements.allow1by1towers = false;
    movements.scafoldingBlocks = []; // (the pathfinder's own spelling)
    return movements;
}

export function createGathering(ctx) {
    const {
        add,
        at,
        body,
        call,
        pathfinderModule,
        perception,
        leaveCanopy,
        pickupDrops,
        progressWatch,
        skills,
        stallWatch,
        withDeadline,
        world,
    } = ctx;
    add(
        'gather',
        'Collect up to count blocks of a type (oak_log, dirt, cobblestone, ...), or the item they drop (coal digs coal_ore, flint digs gravel; wheat_seeds digs grass, which drops them only sometimes, so it keeps going until count seeds have come in). Walks to the nearest one it can see from a standing spot, mines it with your best tool and picks up the drop, then the next. Blocks it cannot reach are skipped and the next is tried. Searches 64 blocks around you for ones in sight; if none is in sight it also tries ones hidden within 12 blocks and no more than 4 below your feet (e.g. stone under the dirt), digging to them. May dig through natural terrain or pillar up to reach one. Up to ~2 minutes; returns what it got.' +
            ' Pass near {x,y,z} to gather around a spot you know about (seen earlier or told by another agent): it walks there first, then only collects within near.radius blocks of it (default 24), e.g. to clear one area.',
        { block: name, count, near: object({ ...coords, radius: integer(2, 48) }, ['x', 'y', 'z']) },
        async (a, { bot: active, signal, deadline }) => {
            const skippedHere = (entry, now) =>
                Boolean(entry) &&
                entry.until > now &&
                (!entry.from || entry.from.distanceTo(active.entity.position) < 8);
            const counts = () =>
                Object.fromEntries(
                    [...new Set(active.inventory.items().map(i => i.name))].map(n => [
                        n,
                        active.inventory
                            .items()
                            .filter(i => i.name === n)
                            .reduce((sum, i) => sum + i.count, 0),
                    ]),
                );
            const before = counts();
            // Under open sky at the start: a gather that tunnels down for stone climbs back out at the
            // end, as a player comes back up with what they dug.
            const startY = Math.floor(active.entity.position.y + 0.01);
            const { x: ox, y: oy, z: oz } = a.near ?? active.entity.position;
            const fromOrigin = p => Math.hypot(p.x - ox, p.y - oy, p.z - oz);
            const startedOutside = underSky(active);
            const types = gatherTypes(active.registry, a.block);
            if (!types.length) {
                const itemOnly = active.registry?.itemsByName?.[a.block];
                throw failWith(
                    'validation',
                    itemOnly
                        ? `${a.block} is an item, and no natural block drops it; craft, smelt or find it another way.`
                        : unknownName(active.registry, 'block', a.block),
                );
            }
            const noTool = toolShortfall(active, types);
            if (noTool) throw failWith('missing_item', `Mined nothing: ${noTool} Get one first.`);
            const { Movements, goals } = await pathfinderModule();
            await leaveCanopy(active, signal);
            let skip = gatherSkips.get(active.username);
            if (!skip) gatherSkips.set(active.username, (skip = new Map()));
            const failedThisCall = new Set();
            const started = Date.now(),
                skipped = [],
                climbs = [],
                minedAt = [];
            let mined = 0,
                misses = 0,
                stopCode = null;
            const onAbort = () => {
                try {
                    active.pathfinder.setGoal(null);
                    active.pathfinder.stop();
                } catch {}
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            const NEAR_R = a.near?.radius ?? 24,
                near = a.near;
            const dNear = p => Math.hypot(p.x - near.x, p.y - near.y, p.z - near.z);
            // Only blocks in view from where you stand are candidates. Asked to clear an area, look again from
            // a few spots inside it (its middle, then around it) before calling it done, as a player walks
            // around the area rather than judging it from one corner.
            const lookouts = near
                ? [
                      [near.x, near.z],
                      ...[0, 1, 2, 3, 4, 5, 6, 7].map(k => [
                          Math.round(near.x + Math.cos((k * Math.PI) / 4) * NEAR_R * 0.6),
                          Math.round(near.z + Math.sin((k * Math.PI) / 4) * NEAR_R * 0.6),
                      ]),
                  ]
                : [];
            const lookedFrom = [];
            const lookAgain = async () => {
                const spread = Math.max(6, NEAR_R * 0.4);
                const here = active.entity.position;
                const seen = [...lookedFrom, [here.x, here.z]];
                const spot = lookouts.find(([x, z]) => seen.every(([sx, sz]) => Math.hypot(x - sx, z - sz) > spread));
                if (!spot || lookedFrom.length >= 6) return false;
                lookedFrom.push(spot);
                try {
                    active.pathfinder.setMovements(noPlacing(guardBuiltBlocks(active, new Movements(active))));
                    await withDeadline(
                        active,
                        active.pathfinder.goto(new goals.GoalNearXZ(spot[0], spot[1], 3)),
                        20000,
                    );
                } catch {
                    if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                }
                return true;
            };
            try {
                if (near && dNear(active.entity.position) > 16) {
                    const watch = stallWatch(active),
                        prog = progressWatch(active, near);
                    try {
                        await untilAbort(
                            requireFunction(skills, 'goToPosition')(active, near.x, near.y, near.z, 8),
                            signal,
                        );
                    } catch {
                        if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                    } finally {
                        watch.stop();
                        prog.stop();
                    }
                    if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                    const p = active.entity.position,
                        d = Math.round(dNear(p));
                    if (d > NEAR_R + 8)
                        throw failWith(
                            'no_path',
                            `Could not get near ${near.x},${near.y},${near.z}: stopped at ${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}, ${d} blocks away. go_to a waypoint toward it, then gather again.`,
                            { near, stoppedAt: { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) } },
                        );
                }
                // Stop early enough to collect drops and report before the action deadline cuts the call off.
                const stopAt = Math.min(started + 100000, (deadline ?? Infinity) - 22000);
                // An item that only drops some of the time (seeds from grass): count means items, so keep
                // mining until that many have come in, within a bound of blocks.
                const byChance =
                    !active.registry?.blocksByName?.[a.block] && chanceDroppers(active.registry, a.block).length > 0;
                const enough = () =>
                    byChance
                        ? (counts()[a.block] ?? 0) - (before[a.block] ?? 0) >= a.count || mined >= a.count * 12
                        : mined >= a.count;
                while (!enough() && misses < 5 && Date.now() < stopAt) {
                    if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                    const now = Date.now();
                    const usable = b =>
                        b &&
                        b.diggable !== false &&
                        !ctx.built?.has(b.position) &&
                        (!near || dNear(b.position) <= NEAR_R) &&
                        !failedThisCall.has(`${b.name}@${posKey(b.position)}`) &&
                        !skippedHere(skip.get(`${b.name}@${posKey(b.position)}`), now);
                    // Fell one tree at a time, as a player does: after a log, take the lowest remaining log of
                    // the same tree before walking to another, so trunks are not left hanging in the air.
                    // Not the column under your own feet while anything else will do: mining that drops you
                    // down a shaft you then have to pillar out of with what you mined. Taking the blocks
                    // beside and ahead of you digs a slope you can walk back up, as a player does.
                    const feet = active.entity.position;
                    const underMe = b =>
                        b.position.x === Math.floor(feet.x) &&
                        b.position.z === Math.floor(feet.z) &&
                        b.position.y < Math.floor(feet.y + 0.01);
                    const pick = list => list.find(b => usable(b) && !underMe(b));
                    // Nearest to where this gather began (or to near), not to where the last block left you:
                    // otherwise each next tree is the one just beyond the last and the call drifts away.
                    const visible = () =>
                        requireFunction(world, 'getNearestBlocks')(active, types, 64, near ? 256 : 64)
                            .map(b => [b, fromOrigin(b.position)])
                            .sort((p, q) => p[1] - q[1])
                            .map(([b]) => b);
                    let target = sameTree(active, minedAt.at(-1), types).find(usable);
                    target ??= pick(visible());
                    // Nothing in sight: try blocks hidden close by (stone under the dirt, ore behind a wall);
                    // the pathfinder digs through natural terrain to get a view of them.
                    if (!target) target = pick(hiddenNearby(active, types));
                    if (!target) target = visible().find(usable) ?? hiddenNearby(active, types).find(usable);
                    if (!target && near && Date.now() < stopAt - 15000 && (await lookAgain())) continue;
                    if (!target) break;
                    const blockStop = new AbortController();
                    const forward = () => blockStop.abort(signal.reason);
                    signal?.addEventListener('abort', forward, { once: true });
                    // (Node fires an over-long or infinite setTimeout at once, so only arm it for a real deadline.)
                    const timer = Number.isFinite(deadline)
                        ? setTimeout(
                              () => blockStop.abort(abortError('gather time limit')),
                              Math.max(0, deadline - 20000 - Date.now()),
                          )
                        : null;
                    // The rest of what is in reach and in view from where the scaffold put you.
                    const fromHere = async (scaffold = []) => {
                        const tower = new Set(scaffold.map(c => posKey(c.position ?? c)));
                        const isVisible = requireFunction(perception, 'isBlockVisible');
                        for (let i = 0; i < 12 && !enough() && !blockStop.signal.aborted; i++) {
                            const p = active.entity.position;
                            const eye = p.offset(0, active.entity.height ?? 1.62, 0);
                            let best = null;
                            for (let dx = -5; dx <= 5; dx++)
                                for (let dy = -5; dy <= 5; dy++)
                                    for (let dz = -5; dz <= 5; dz++) {
                                        const b = active.blockAt(
                                            eye.offset(dx, dy, dz).floored?.() ?? eye.offset(dx, dy, dz),
                                        );
                                        if (
                                            !b ||
                                            !types.includes(b.name) ||
                                            !usable(b) ||
                                            tower.has(posKey(b.position))
                                        )
                                            continue;
                                        const d = eye.distanceTo(b.position.offset(0.5, 0.5, 0.5));
                                        if (d > 4.5 || (best && d >= best.d) || !isVisible(active, b, 4.5)) continue;
                                        best = { b, d };
                                    }
                            if (!best) return;
                            const tool = active.pathfinder?.bestHarvestTool?.(best.b);
                            if (tool) await active.equip(tool, 'hand');
                            await untilAbort(active.dig(best.b, true), blockStop.signal);
                            minedAt.push(best.b.position.clone());
                            mined++;
                        }
                    };
                    let outcome;
                    try {
                        outcome = await mineOne(
                            active,
                            target,
                            Movements,
                            goals,
                            blockStop.signal,
                            stopAt + 15000,
                            climbs,
                            fromHere,
                        );
                    } catch (error) {
                        if (signal?.aborted || !blockStop.signal.aborted) throw error;
                        break;
                    } finally {
                        clearTimeout(timer);
                        signal?.removeEventListener('abort', forward);
                    }
                    if (blockStop.signal.aborted && !signal?.aborted) break;
                    if (outcome === true) {
                        minedAt.push(target.position.clone());
                        mined++;
                        misses = 0;
                        // Pick the drop up on the way, as a player does, rather than leaving it all for the
                        // final sweep (which has seconds for what took minutes to mine).
                        if (!signal?.aborted) await collectNear(active, target.position, goals, signal, Movements);
                        continue;
                    }
                    if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                    const { x, y, z } = target.position;
                    // Unreachable from here is not unreachable: the skip lapses once you move away or after a while.
                    // Within one call a block that failed is not tried again: moving (even up a scaffold
                    // built for it) would otherwise lift the skip and walk back to the same log.
                    failedThisCall.add(`${target.name}@${posKey(target.position)}`);
                    skip.set(`${target.name}@${posKey(target.position)}`, {
                        until: now + 180000,
                        from: active.entity.position.clone(),
                    });
                    skipped.push({ at: { x, y, z }, block: target.name, code: outcome.code, reason: outcome.reason });
                    misses++;
                    if (outcome.code === 'missing_item') {
                        stopCode = 'missing_item';
                        break;
                    }
                }
            } finally {
                signal?.removeEventListener('abort', onAbort);
            }
            if (!mined) {
                if (skipped.length) {
                    const code = stopCode ?? skipped[skipped.length - 1].code;
                    throw failWith(
                        code,
                        `Mined no ${a.block}. Tried ${skipped.length} block(s): ${skipped.map(s => `${s.at.x},${s.at.y},${s.at.z} ${s.reason}`).join('; ')}.` +
                            (code === 'missing_item'
                                ? ''
                                : ' From where you are now those are skipped for 3 minutes; call gather again to try others, or move somewhere else and they can be tried again.'),
                        { tried: skipped.slice(0, 6) },
                    );
                }
                const far = requireFunction(world, 'getNearestBlocks')(active, types, 256, 16).find(
                    b => !ctx.built?.has(b.position),
                );
                const p = active.entity.position;
                const nowMs = Date.now();
                const passed = requireFunction(world, 'getNearestBlocks')(active, types, 64, 64).filter(b =>
                    skippedHere(skip.get(`${b.name}@${posKey(b.position)}`), nowMs),
                ).length;
                const skipNote = passed
                    ? ` ${passed} ${a.block} nearby failed earlier from where you stand and are skipped for now; move a few blocks (go_to) and they will be tried again.`
                    : '';
                if (near)
                    throw failWith(
                        'not_found',
                        `No reachable ${a.block} within ${NEAR_R} blocks of ${near.x},${near.y},${near.z} (you are at ${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}${lookedFrom.length ? `; also looked from ${lookedFrom.length} other spot${lookedFrom.length === 1 ? '' : 's'} in the area` : ''}). It may be gone, out of view or buried.${skipNote}` +
                            (far
                                ? ` Nearest ${far.name} you can see is at ${far.position.x},${far.position.y},${far.position.z} (${Math.round(p.distanceTo(far.position))} blocks away).`
                                : ''),
                        far ? { near, nearest: { x: far.position.x, y: far.position.y, z: far.position.z } } : { near },
                    );
                const buried = far ? null : buriedNearest(active, types);
                if (buried && buried.depth <= 0) {
                    const up = buried.y - Math.floor(p.y);
                    throw failWith(
                        'not_found',
                        `None in view from here. The nearest ${buried.name} is at ${buried.x},${buried.y},${buried.z}, ${buried.distance} blocks away${up > 2 ? ` and ${up} blocks above you` : ''} (you are at ${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}${up > 2 && !underSky(active) ? ', under cover' : ''}). go_to near it, then gather again.`,
                        { nearest: { x: buried.x, y: buried.y, z: buried.z } },
                    );
                }
                if (buried)
                    throw failWith(
                        'not_found',
                        `None in sight. The nearest ${buried.name} is buried at ${buried.x},${buried.y},${buried.z}, ${buried.depth} blocks under the surface there (you are at ${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}). Dig down to it (break_area a staircase going down, so you can walk back up), or look for exposed ${buried.name} on a hillside, cliff or cave.`,
                        { nearest: { x: buried.x, y: buried.y, z: buried.z }, depth: buried.depth },
                    );
                throw failWith(
                    'not_found',
                    far
                        ? `No reachable ${a.block} within 64 blocks. Nearest seen is ${far.name} at ${far.position.x},${far.position.y},${far.position.z} (${Math.round(p.distanceTo(far.position))} blocks away): go_to near it, then gather again.${skipNote}`
                        : `No ${a.block} in the loaded world around you (256 blocks).` +
                              (crafted(active, a.block, types)
                                  ? ` ${a.block} does not occur naturally; it is crafted (craft it).`
                                  : alsoCrafted(active, a.block, types)
                                    ? ` It comes from ${types.join(', ')}, none of which is around; ${a.block} can also be crafted (craft it).`
                                    : ' Explore in a new direction with go_to, then gather again.'),
                    far ? { nearest: { x: far.position.x, y: far.position.y, z: far.position.z } } : {},
                );
            }
            if (!signal?.aborted) await leaveCanopy(active, signal);
            if (!signal?.aborted)
                await sweepDrops(active, minedAt, goals, signal, {
                    ms: Math.max(1000, Math.min(10000, (deadline ?? Infinity) - Date.now() - 4000)),
                });
            let climbedBack = null;
            // Walking downhill also lowers y; only call it depth when the bot is not out on the ground.
            let onGround = false;
            const nowY = Math.floor(active.entity.position.y + 0.01);
            const left = (deadline ?? Date.now() + 120000) - Date.now();
            if (startedOutside && nowY < startY - 3 && !signal?.aborted && left > 20000 && ctx.toSurface) {
                try {
                    await settleInventory(active);
                    const beforeClimb = counts();
                    const up = await ctx.toSurface(active, signal, Math.min(45000, left - 12000));
                    if (up?.alreadyAtSurface) onGround = true;
                    if (up && !up.alreadyAtSurface) {
                        climbedBack = { from: up.from, to: up.position };
                        await settleInventory(active);
                        const nowHave = counts();
                        // Climbing out of a shaft stacks blocks under you; say what it took from what you mined.
                        const used = Object.fromEntries(
                            Object.keys(beforeClimb)
                                .map(n => [n, (beforeClimb[n] ?? 0) - (nowHave[n] ?? 0)])
                                .filter(([, d]) => d > 0),
                        );
                        if (Object.keys(used).length) climbedBack.blocksUsedToClimb = used;
                    }
                } catch (error) {
                    if (signal?.aborted) throw signal.reason ?? error;
                }
            }
            await settleInventory(active);
            const after = counts();
            const gained = Object.keys(after).some(n => (after[n] ?? 0) > (before[n] ?? 0));
            return {
                mined,
                requested: a.count,
                ...(gained
                    ? {}
                    : {
                          dropsMissed: chanceDroppers(active.registry, a.block).length
                              ? `None of the ${mined} block(s) mined dropped ${a.block}; ${chanceDroppers(active.registry, a.block).join(' / ')} only drop it some of the time. Gather again to mine more.`
                              : 'Mined blocks but no drops reached your inventory; they may be stuck in leaves, water or out of reach. Look nearby with observe_world or gather again.',
                      }),
                inventoryDelta: Object.fromEntries(
                    [...new Set([...Object.keys(before), ...Object.keys(after)])]
                        .map(n => [n, (after[n] ?? 0) - (before[n] ?? 0)])
                        .filter(([, delta]) => delta),
                ),
                ...(skipped.length ? { skipped: skipped.slice(0, 5) } : {}),
                ...(climbs.length ? { scaffoldClimbs: climbs.slice(0, 5) } : {}),
                ...(lookedFrom.length ? { walkedToLookFrom: lookedFrom.map(([x, z]) => ({ x, z })) } : {}),
                ...(climbedBack ? { climbedBackToSurface: climbedBack } : {}),
                ...(!climbedBack && !onGround && nowY < startY - 3 && !underSky(active)
                    ? {
                          depthNote: `You are now at y=${Math.floor(active.entity.position.y)}, ${startY - Math.floor(active.entity.position.y)} blocks below where this gather started.`,
                      }
                    : {}),
                note: 'Mined count is not pickup count; inspect inventory delta. May partially complete.',
            };
        },
        { ...body, required: ['block', 'count'] },
    );
    // Dig out the natural blocks on the line from your eyes to a hidden block, as a player would.
    // A block further down than arm's reach gets a sloping tunnel: dig what is in reach along that
    // line, step down into it, and repeat. Stops at built blocks, unbreakable blocks and lava.
    async function digToward(active, pos, signal, { Movements, goals } = {}) {
        const centre = pos.offset(0.5, 0.5, 0.5);
        if (typeof active.world?.raycast !== 'function') return;
        const dug = [];
        const lavaBeside = q =>
            [
                [1, 0, 0],
                [-1, 0, 0],
                [0, 1, 0],
                [0, 0, 1],
                [0, 0, -1],
            ].some(([dx, dy, dz]) => /lava/.test(active.blockAt(q.offset(dx, dy, dz))?.name ?? ''));
        const stepIn = async () => {
            if (!Movements || !goals || !active.pathfinder?.goto) return false;
            const from = active.entity.position.clone();
            for (const goal of [
                new goals.GoalNear(pos.x, pos.y, pos.z, 2),
                ...dug
                    .slice()
                    .reverse()
                    .map(q => new goals.GoalBlock(q.x, q.y, q.z)),
            ].slice(0, 3)) {
                try {
                    active.pathfinder.setMovements(noPlacing(guardBuiltBlocks(active, new Movements(active))));
                    await withDeadline(active, active.pathfinder.goto(goal), 6000);
                } catch {
                    if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                }
                if (active.entity.position.distanceTo(from) > 0.7) return true;
            }
            return false;
        };
        for (let i = 0; i < 14; i++) {
            if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
            const eye = active.entity.position.offset(0, active.entity.eyeHeight ?? 1.62, 0);
            const d = eye.distanceTo(centre);
            const hit = active.world.raycast(eye, centre.minus(eye).normalize(), d + 0.5);
            const clear = !hit || hit.position.equals(pos);
            // Reach is to the nearest point of the block, as for a player: a leaf 4.9 from your eye to its centre
            // is 4 to its face and can be cut (probe r184: cutting stopped one leaf short of the log).
            const toFace = q =>
                Math.hypot(
                    Math.max(q.x - eye.x, 0, eye.x - (q.x + 1)),
                    Math.max(q.y - eye.y, 0, eye.y - (q.y + 1)),
                    Math.max(q.z - eye.z, 0, eye.z - (q.z + 1)),
                );
            if (clear || toFace(hit.position) > 4.5) {
                if (d <= 4.5 || !(await stepIn())) return;
                continue;
            }
            if (!NATURAL_TERRAIN.test(hit.name) || ctx.built?.has(hit.position)) return;
            // Never dig out what you stand on when that drops you further than a safe fall, e.g.
            // leaves under your feet on a tree top with the log you want below them.
            const feet = active.entity.position;
            const fx = Math.floor(feet.x),
                fy = Math.floor(feet.y + 0.01),
                fz = Math.floor(feet.z);
            if (hit.position.x === fx && hit.position.z === fz && hit.position.y < fy) {
                const drop = fy - hit.position.y + openDropBelow(active, fx, hit.position.y, fz);
                if (drop > SAFE_DROP) return;
            }
            const b = active.blockAt(hit.position);
            if (!b || b.diggable === false || lavaBeside(hit.position)) return;
            const tool = active.pathfinder?.bestHarvestTool?.(b);
            if (tool) await active.equip(tool, 'hand');
            await untilAbort(active.dig(b, true), signal);
            dug.push(hit.position.clone());
        }
    }
    // An item that is not a block itself but has a recipe (stick: dead_bush drops it, planks make it).
    function alsoCrafted(active, wanted, types) {
        if (active.registry?.blocksByName?.[wanted] || types.includes(wanted)) return false;
        const id = active.registry?.itemsByName?.[wanted]?.id;
        try {
            return id != null && (active.recipesAll?.(id, null, true)?.length ?? 0) > 0;
        } catch {
            return false;
        }
    }
    function crafted(active, wanted, types) {
        if (types.some(t => NATURAL_TERRAIN.test(t) || /_(log|stem|wood|hyphae)$/.test(t))) return false;
        const id = active.registry?.itemsByName?.[wanted]?.id;
        try {
            return id != null && (active.recipesAll?.(id, null, true)?.length ?? 0) > 0;
        } catch {
            return false;
        }
    }
    // The nearest matching block within 24 blocks that is out of sight under the ground, with how deep
    // it sits below the surface of its column.
    function underSky(active) {
        const p = active.entity.position;
        for (let y = Math.floor(p.y) + 2; y < Math.floor(p.y) + 64; y++) {
            const b = active.blockAt?.(p.offset(0, y - p.y, 0));
            if (!b) break;
            if (b.boundingBox === 'block' && !/(_leaves|_log)$/.test(b.name)) return false;
        }
        return true;
    }
    function buriedNearest(active, types) {
        const ids = types.map(t => active.registry?.blocksByName?.[t]?.id).filter(id => id != null);
        if (!ids.length || typeof active.findBlocks !== 'function') return null;
        const me = active.entity.position;
        const pos = active.findBlocks({ matching: ids, maxDistance: 24, count: 1 })?.[0];
        if (!pos) return null;
        let top = pos.y;
        for (let y = pos.y + 1; y <= pos.y + 64; y++) {
            const b = active.blockAt(pos.offset(0, y - pos.y, 0));
            if (!b) break;
            if (b.boundingBox === 'block' && !/(_leaves|_log)$/.test(b.name)) top = y;
            else if (y - top > 3) break;
        }
        const b = active.blockAt(pos);
        return b
            ? {
                  name: b.name,
                  x: pos.x,
                  y: pos.y,
                  z: pos.z,
                  depth: top - pos.y,
                  distance: Math.round(me.distanceTo(pos)),
              }
            : null;
    }
    function hiddenNearby(active, types) {
        const ids = types.map(t => active.registry?.blocksByName?.[t]?.id).filter(id => id != null);
        if (!ids.length || typeof active.findBlocks !== 'function') return [];
        // At most 7 below the ground around you: enough to reach the stone under a normal layer of
        // dirt, as a player digs down for their first cobblestone, without chasing ore into the depths.
        // (go_to and return_to_surface climb back out of a hole that deep.)
        // Anchor the floor to the ground level around you, not your feet, so repeated calls from inside a
        // shaft do not keep going deeper.
        const me = active.entity.position;
        const tops = [
            [4, 0],
            [-4, 0],
            [0, 4],
            [0, -4],
        ]
            .map(([dx, dz]) => {
                for (let y = Math.floor(me.y) + 12; y >= Math.floor(me.y) - 40; y--) {
                    const b = active.blockAt(me.offset(dx, y - me.y, dz));
                    if (b && b.boundingBox === 'block' && !/(_leaves|_log)$/.test(b.name)) return y;
                }
                return null;
            })
            .filter(Number.isFinite)
            .sort((p, q) => p - q);
        const ground = tops.length ? tops[Math.floor(tops.length / 2)] : Math.floor(me.y) - 1;
        const floor = Math.min(Math.floor(me.y), ground + 1) - 7;
        return active
            .findBlocks({ matching: ids, maxDistance: 12, count: 48 })
            .filter(p => p.y >= floor)
            .map(p => active.blockAt(p))
            .filter(Boolean);
    }
    // The logs (or stems) still standing in the tree a just-mined log belonged to: those connected to
    // its position through other logs, within 6 blocks sideways and 16 up; lowest first.
    function sameTree(active, from, types) {
        if (!from || !types.every(t => /_(log|stem)$/.test(t)) || typeof active.blockAt !== 'function') return [];
        const inTree = q =>
            Math.abs(q.x - from.x) <= 6 && Math.abs(q.z - from.z) <= 6 && q.y >= from.y - 1 && q.y <= from.y + 16;
        const seen = new Set([posKey(from)]),
            out = [];
        // From the mined spot (air now) through connected logs only.
        let frontier = [from];
        while (frontier.length && seen.size < 300) {
            const next = [];
            for (const p of frontier)
                for (let dx = -1; dx <= 1; dx++)
                    for (let dy = -1; dy <= 1; dy++)
                        for (let dz = -1; dz <= 1; dz++) {
                            const q = p.offset(dx, dy, dz);
                            const k = posKey(q);
                            if (seen.has(k) || !inTree(q)) continue;
                            seen.add(k);
                            const b = active.blockAt(q);
                            if (b && types.includes(b.name)) {
                                out.push(b);
                                next.push(q);
                            }
                        }
            frontier = next;
        }
        return out.sort((p, q) => p.position.y - q.position.y);
    }
    // A log too high to reach from the ground (the top of a tree whose trunk is gone, or a tall trunk):
    // build a short scaffold tower beside it, or under it when it floats, from dirt, cobblestone,
    // planks or logs you carry, as a player pillars up. Returns the scaffold cells, or null.
    async function climbToward(active, pos, signal, Movements) {
        const { tower, walkTo, scaffoldName, passable, solidSupport } = ctx;
        const leafy = b => /_leaves$/.test(b?.name ?? '') && !ctx.built?.has(b.position);
        if (![tower, walkTo, scaffoldName, passable, solidSupport].every(f => typeof f === 'function')) return null;
        const feet = active.entity.position;
        // Nearly level with it and close by: a tower would not help. Level with it but across a canopy you stand
        // on, it can: from the ground below, a few blocks up reaches it (probe r185).
        if (pos.y - Math.floor(feet.y + 0.01) < 3 && Math.hypot(pos.x + 0.5 - feet.x, pos.z + 0.5 - feet.z) <= 3)
            return null;
        const scaf = scaffoldName(active);
        const have = (active.inventory?.items?.() ?? []).filter(i => i.name === scaf).reduce((n, i) => n + i.count, 0);
        if (!have) return null;
        const options = [];
        for (let dx = -1; dx <= 1; dx++)
            for (let dz = -1; dz <= 1; dz++) {
                const x = pos.x + dx,
                    z = pos.z + dz;
                // Under the log your head must stay below it; beside it you can stand a level higher.
                const standY = dx === 0 && dz === 0 ? pos.y - 2 : pos.y - 1;
                // Start from the first solid block below, or from the ground under any canopy there.
                const grounds = new Set();
                for (const through of [passable, b => passable(b) || leafy(b)]) {
                    let g = standY - 1;
                    while (g > standY - 10 && through(at(active, x, g, z))) g--;
                    if (solidSupport(at(active, x, g, z))) grounds.add(g);
                }
                for (const g of grounds) {
                    // Room to stand at the foot of the tower; above that, leaves are cut on the way up.
                    let clear = passable(at(active, x, g + 1, z)) && passable(at(active, x, g + 2, z)),
                        leaves = 0;
                    for (let y = g + 3; y <= standY + 1 && clear; y++) {
                        const b = at(active, x, y, z);
                        if (passable(b)) continue;
                        if (leafy(b)) leaves++;
                        else clear = false;
                    }
                    const height = standY - (g + 1);
                    if (!clear || height < 1 || height > Math.min(have, 8)) continue;
                    options.push({
                        base: { x, y: g + 1, z },
                        stand: { x, y: standY, z },
                        height,
                        leaves,
                        move: Math.hypot(x + 0.5 - feet.x, g + 1 - feet.y, z + 0.5 - feet.z),
                    });
                }
            }
        // Cheapest first: levels to build, leaves to cut, and how far the foot is above or below you
        // (a foot on top of the canopy is rarely one you can walk to).
        const cost = o => o.height + o.leaves + 2 * Math.abs(o.base.y - Math.floor(feet.y + 0.01));
        options.sort((p, q) => cost(p) - cost(q) || p.move - q.move);
        const moves = noPlacing(guardBuiltBlocks(active, new Movements(active)));
        for (const o of options.slice(0, 4)) {
            if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
            const cells = [];
            try {
                await walkTo(active, { stand: o.base }, moves, signal);
                for (let level = 0; level < o.height; level++) {
                    // The cell your head rises into on this jump.
                    const y = Math.floor(active.entity.position.y + 0.01) + 2;
                    const b = at(active, o.stand.x, y, o.stand.z);
                    if (b && leafy(b)) await untilAbort(active.dig(b, true), signal);
                    await tower(active, { stand: o.stand, height: 1, scaffold: scaf }, signal, cells);
                }
                return cells;
            } catch (error) {
                if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                if (cells.length) await ctx.removeScaffold(active, cells, { x: NaN, y: NaN, z: NaN });
            }
        }
        return null;
    }
    async function mineOne(active, block, Movements, goals, signal, until = Infinity, climbs = null, more = null) {
        const scaffold = [];
        let outcome;
        try {
            outcome = await mineOneFrom(active, block, Movements, goals, signal, until, scaffold);
            // Up a scaffold already: take what else is in reach from the top before climbing down, as a player
            // does, rather than tearing the tower down and building it again for the log above (probe r180).
            if (outcome === true && scaffold.length && more && !signal?.aborted)
                try {
                    await more(scaffold);
                } catch (error) {
                    if (signal?.aborted) throw error;
                }
        } finally {
            if (scaffold.length) {
                const back = await ctx.removeScaffold(active, scaffold, { x: NaN, y: NaN, z: NaN });
                const left = back.left.filter(c => !/^now (air|cave_air)\b/.test(c.reason));
                climbs?.push({
                    toReach: posKey(block.position),
                    scaffold: scaffold[0].name,
                    placed: scaffold.length,
                    removed: scaffold.length - left.length,
                    ...(left.length ? { left } : {}),
                });
            }
        }
        if (outcome === true && scaffold.length && !signal?.aborted)
            await pickupDrops(active, block.position, goals, signal);
        return outcome;
    }
    async function mineOneFrom(active, block, Movements, goals, signal, until, scaffold) {
        const pos = block.position;
        const inReach = b =>
            active.entity.position.distanceTo(pos) <= 5 &&
            requireFunction(perception, 'isBlockVisible')(active, b, 4.5);
        const hidden = !requireFunction(perception, 'isBlockVisible')(active, block, 64);
        const climbInto = async () => {
            if (scaffold.length || Date.now() > until - 5000) return false;
            const cells = await climbToward(active, pos, signal, Movements);
            if (cells) scaffold.push(...cells);
            return Boolean(cells);
        };
        let walkFailed = null;
        // Walking is capped by the time gather has left, so one far block cannot run past its deadline.
        const walkMs = Math.min(20000, until - Date.now());
        if (!inReach(block) && walkMs < 3000) return { code: 'timeout', reason: 'out of time for this gather' };
        if (!inReach(block)) {
            try {
                active.pathfinder.setMovements(noPlacing(new Movements(active)));
                await withDeadline(
                    active,
                    active.pathfinder.goto(
                        hidden ? new goals.GoalNear(pos.x, pos.y, pos.z, 3) : lookAtGoal(goals, block, active.world),
                    ),
                    walkMs,
                );
            } catch (error) {
                if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                // No path to a view of it, and no climb: still try cutting what is in the way from where the walk
                // ended (probe r183: a log 2 above you on a canopy, behind its own leaves).
                if (!hidden && !(await climbInto()))
                    walkFailed = `no walkable spot with a view of it (${String(error?.message ?? error).slice(0, 60)})`;
            }
        }
        // A buried block, or one in view but blocked from where you ended up: dig out the natural blocks
        // between your eyes and it, as a player would.
        if (hidden || !inReach(active.blockAt(pos) ?? block))
            await digToward(active, pos, signal, { Movements, goals });
        if (!inReach(active.blockAt(pos) ?? block) && (await climbInto()))
            await digToward(active, pos, signal, { Movements, goals });
        const fresh = active.blockAt(pos);
        if (!fresh || fresh.name !== block.name)
            return { code: 'action_failed', reason: `changed to ${fresh?.name ?? 'unloaded'} before mining` };
        if (!inReach(fresh))
            return walkFailed
                ? { code: 'no_path', reason: walkFailed }
                : {
                      code: 'not_visible_or_range',
                      reason: 'still not visible within reach after walking (leaves or blocks in the way)',
                  };
        const tool = active.pathfinder?.bestHarvestTool?.(fresh);
        if (tool) await active.equip(tool, 'hand');
        if (fresh.canHarvest && !fresh.canHarvest(active.heldItem ? active.heldItem.type : null)) {
            return {
                code: 'missing_item',
                reason: `needs a better tool to harvest ${fresh.name} (e.g. a wooden pickaxe for stone)`,
            };
        }
        try {
            await untilAbort(active.dig(fresh, true), signal);
        } catch (error) {
            if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
            // Mineflayer aborts a dig when the block changes under it, e.g. another player broke it first.
            const now = active.blockAt(pos);
            return {
                code: 'action_failed',
                reason:
                    now && now.name !== fresh.name
                        ? `changed to ${now.name} while mining (someone else may have broken it)`
                        : `mining stopped: ${String(error?.message ?? error).slice(0, 80)}`,
            };
        }
        // Off a scaffold, the tower comes down first (mineOne), then the drop is picked up.
        if (!scaffold.length) await pickupDrops(active, pos, goals, signal);
        return true;
    }
    // The item a just-mined block dropped, if it lies within a couple of blocks: walk onto it (2 s at most).
    async function collectNear(active, at, goals, signal, Movements) {
        await new Promise(r => setTimeout(r, 250));
        const me = active.entity.position;
        const drop = Object.values(active.entities ?? {})
            .filter(
                e =>
                    e.name === 'item' &&
                    e.position &&
                    e.position.distanceTo(at) < 2.5 &&
                    e.position.distanceTo(me) > 1.2 &&
                    Math.abs(e.position.y - me.y) <= 2,
            )
            .sort((p, q) => p.position.distanceTo(me) - q.position.distanceTo(me))[0];
        if (!drop || signal?.aborted) return;
        const d = drop.position;
        try {
            // A drop often lies in the one-block-high gap the mining left; the pathfinder may dig natural
            // blocks (never anyone's build) to step down to it.
            if (Movements) active.pathfinder.setMovements(noPlacing(guardBuiltBlocks(active, new Movements(active))));
            await withDeadline(
                active,
                active.pathfinder.goto(new goals.GoalBlock(Math.floor(d.x), Math.floor(d.y), Math.floor(d.z))),
                4000,
            );
        } catch {}
    }
    async function sweepDrops(active, positions, goals, signal, { ms = 10000, max = 12 } = {}) {
        if (!positions.length) return;
        await new Promise(r => setTimeout(r, 600));
        const until = Date.now() + ms,
            tried = new Set();
        for (let i = 0; i < max && Date.now() < until && !signal?.aborted; i++) {
            const me = active.entity.position;
            const drop = Object.values(active.entities ?? {})
                .filter(
                    e =>
                        e.name === 'item' &&
                        !tried.has(e.id) &&
                        e.position &&
                        e.position.y > me.y - SAFE_DROP - 0.5 &&
                        (e.position.distanceTo(me) < 5 || positions.some(p => e.position.distanceTo(p) < 8)),
                )
                .sort((p, q) => p.position.distanceTo(me) - q.position.distanceTo(me))[0];
            if (!drop) return;
            tried.add(drop.id);
            const d = drop.position;
            try {
                await withDeadline(
                    active,
                    active.pathfinder.goto(new goals.GoalBlock(Math.floor(d.x), Math.floor(d.y), Math.floor(d.z))),
                    Math.max(500, Math.min(3000, until - Date.now())),
                );
            } catch {
                continue;
            }
            await new Promise(r => setTimeout(r, 250));
        }
    }
    add(
        'break_block',
        "Break one visible block with your best tool and pick up what it drops. Do not modify another player's build.",
        coords,
        async (a, ctx) => {
            const active = ctx.bot;
            const before = at(active, a.x, a.y, a.z);
            // Already empty: what the caller wanted (a clear cell) is true, so say so rather than fail.
            if (before && ['air', 'cave_air', 'void_air'].includes(before.name))
                return {
                    broken: false,
                    alreadyEmpty: true,
                    note: `${a.x},${a.y},${a.z} is already air; nothing to break.`,
                };
            const short = toolShortfall(active, [before?.name].filter(Boolean));
            if (short) throw failWith('missing_item', `Not broken: ${short}`);
            try {
                const target = at(active, a.x, a.y, a.z);
                const seen = b =>
                    b &&
                    active.entity.position.distanceTo(b.position) <= 5 &&
                    (perception.isBlockFaceVisible ?? requireFunction(perception, 'isBlockVisible'))(active, b, 4.5);
                if (target && target.name !== 'air' && !seen(target)) {
                    const { goals, Movements } = await pathfinderModule();
                    active.pathfinder.setMovements(noPlacing(new Movements(active)));
                    await withDeadline(active, active.pathfinder.goto(lookAtGoal(goals, target, active.world)), 20000);
                }
            } catch (error) {
                if (ctx.signal?.aborted || error?.name === 'AbortError') throw error;
            }
            const hold = holdsYouUp(active, a.x, a.y, a.z);
            if (hold)
                throw failWith(
                    'would_fall',
                    `Not breaking ${a.x},${a.y},${a.z}: it is the block holding you up, with an open drop of ${fmtDrop(hold)} blocks under it, so you would fall. Stand on solid ground beside it and break it from there, or go down by digging a staircase (break_area one step lower and one block forward each time).`,
                    { drop: fmtDrop(hold) },
                );
            const tally = () => {
                const m = {};
                for (const i of active.inventory?.items?.() ?? []) m[i.name] = (m[i.name] ?? 0) + i.count;
                return m;
            };
            const had = tally();
            const r = await call('breakAt', b => [b.x, b.y, b.z])(a, ctx);
            if (r !== false) {
                try {
                    const { goals, Movements } = await pathfinderModule();
                    active.pathfinder?.setMovements?.(new Movements(active));
                    await pickupDrops(
                        active,
                        active.entity.position.offset(
                            a.x + 0.5 - active.entity.position.x,
                            a.y + 0.5 - active.entity.position.y,
                            a.z + 0.5 - active.entity.position.z,
                        ),
                        goals,
                        ctx.signal,
                    );
                } catch (error) {
                    if (ctx.signal?.aborted || error?.name === 'AbortError') throw error;
                }
                // Say what the block gave, so a wrong guess about drops (grass_block for seeds) shows
                // up in the result instead of only in the inventory later.
                if (r === true && before?.name) {
                    await settleInventory(active);
                    const now = tally();
                    const got = Object.fromEntries(
                        Object.keys(now)
                            .map(n => [n, now[n] - (had[n] ?? 0)])
                            .filter(([, d]) => d > 0),
                    );
                    return {
                        broke: before.name,
                        pickedUp: Object.keys(got).length
                            ? got
                            : 'nothing (it dropped nothing, or the drop is still on the ground)',
                    };
                }
            }
            return r;
        },
        body,
    );
    function holdsYouUp(active, x, y, z) {
        const p = active.entity.position,
            fy = Math.floor(p.y + 0.01);
        if (y !== fy - 1) return 0;
        let under = false,
            other = false;
        for (const cx of new Set([Math.floor(p.x - 0.3), Math.floor(p.x + 0.3)]))
            for (const cz of new Set([Math.floor(p.z - 0.3), Math.floor(p.z + 0.3)])) {
                if (cx === x && cz === z) under = true;
                else if (at(active, cx, fy - 1, cz)?.boundingBox === 'block') other = true;
            }
        if (!under || other) return 0;
        const d = 1 + openDropBelow(active, x, fy - 1, z);
        return d > SAFE_DROP ? d : 0;
    }
    async function approachToBreak(active, c, ctx) {
        try {
            const target = at(active, c.x, c.y, c.z);
            const seen = b =>
                b &&
                active.entity.position.distanceTo(b.position) <= 5 &&
                (perception.isBlockFaceVisible ?? requireFunction(perception, 'isBlockVisible'))(active, b, 4.5);
            if (target && target.name !== 'air' && !seen(target)) {
                const { goals, Movements } = await pathfinderModule();
                active.pathfinder.setMovements(noPlacing(new Movements(active)));
                await withDeadline(active, active.pathfinder.goto(lookAtGoal(goals, target, active.world)), 20000);
            }
        } catch (error) {
            if (ctx.signal?.aborted || error?.name === 'AbortError') throw error;
        }
    }
    const AREA_MAX = 96;
    add(
        'break_area',
        'Break every block in a box from (x1,y1,z1) to (x2,y2,z2), up to 96 blocks, e.g. a 1x2x16 tunnel, a 3x3x3 room, or one step of a staircase. Works the nearest column first, top block down, walking within reach as needed (it never steps off a drop of more than 3 blocks), then picks up the drops. Skips air, liquids, unbreakable blocks, blocks you lack the tool to harvest, and the block holding you up over a drop; also skips built blocks (planks, bricks, glass, redstone...) unless include_built is true. Up to ~2 minutes per call; reports what it broke, what it picked up and why anything was skipped. Safe way down: a staircase, breaking the 1-wide, 3-high slice one block forward and one block lower each step, then stepping into it.',
        {
            x1: coords.x,
            y1: coords.y,
            z1: coords.z,
            x2: coords.x,
            y2: coords.y,
            z2: coords.z,
            include_built: { type: 'boolean' },
        },
        async (a, ctx) => {
            const active = ctx.bot,
                signal = ctx.signal;
            const [X0, X1] = [Math.min(a.x1, a.x2), Math.max(a.x1, a.x2)],
                [Y0, Y1] = [Math.min(a.y1, a.y2), Math.max(a.y1, a.y2)],
                [Z0, Z1] = [Math.min(a.z1, a.z2), Math.max(a.z1, a.z2)];
            const volume = (X1 - X0 + 1) * (Y1 - Y0 + 1) * (Z1 - Z0 + 1);
            if (volume > AREA_MAX)
                throw failWith(
                    'too_large',
                    `That box is ${volume} blocks; break_area takes up to ${AREA_MAX} per call (e.g. 2x3x16). Split it into smaller boxes.`,
                    { volume },
                );
            const p0 = active.entity.position,
                mid = { x: (X0 + X1 + 1) / 2, y: (Y0 + Y1 + 1) / 2, z: (Z0 + Z1 + 1) / 2 };
            if (Math.hypot(mid.x - p0.x, mid.y - p0.y, mid.z - p0.z) > 48)
                throw failWith(
                    'too_far',
                    `That box is more than 48 blocks from you (you are at ${Math.round(p0.x)},${Math.round(p0.y)},${Math.round(p0.z)}); go_to near it first.`,
                );
            const counts = () => {
                const m = {};
                for (const it of active.inventory?.items?.() ?? []) m[it.name] = (m[it.name] ?? 0) + it.count;
                return m;
            };
            const empty = n => !n || /^(air|cave_air|void_air)$/.test(n);
            const before = counts(),
                until = Math.min(Date.now() + 180000, (ctx.deadline ?? Infinity) - 8000),
                todo = [],
                skipped = [],
                byBlock = {};
            for (let x = X0; x <= X1; x++)
                for (let y = Y1; y >= Y0; y--) for (let z = Z0; z <= Z1; z++) todo.push({ x, y, z });
            let broke = 0;
            while (todo.length && Date.now() < until) {
                if (signal?.aborted) throw abortError('break_area cancelled');
                const me = active.entity.position,
                    flat = c => Math.hypot(c.x + 0.5 - me.x, c.z + 0.5 - me.z);
                todo.sort((p, q) => flat(p) - flat(q) || q.y - p.y);
                const c = todo.shift(),
                    b = at(active, c.x, c.y, c.z);
                if (!b || empty(b.name)) continue;
                const skip = reason => skipped.push({ x: c.x, y: c.y, z: c.z, block: b.name, reason });
                if (b.name === 'water' || b.name === 'lava') {
                    skip('liquid');
                    continue;
                }
                if (b.diggable === false || b.name === 'bedrock') {
                    skip('unbreakable');
                    continue;
                }
                if (
                    !a.include_built &&
                    (!(NATURAL_TERRAIN.test(b.name) || TREES_AND_PLANTS.test(b.name)) || ctx.built?.has(b.position))
                ) {
                    skip(
                        ctx.built?.has(b.position)
                            ? `placed by ${ctx.built.builder(b.position) || 'an agent'}; pass include_built:true to break it`
                            : 'built block; pass include_built:true to break it',
                    );
                    continue;
                }
                let hold = holdsYouUp(active, c.x, c.y, c.z);
                if (!hold) {
                    await approachToBreak(active, c, ctx);
                    hold = holdsYouUp(active, c.x, c.y, c.z);
                }
                if (hold) {
                    skip(`holds you up over an open drop of ${fmtDrop(hold)} blocks`);
                    continue;
                }
                const mark = String(active.output || '').length;
                let r;
                try {
                    r = await call('breakAt', q => [q.x, q.y, q.z])(c, ctx);
                } catch (error) {
                    if (signal?.aborted || error?.name === 'AbortError') throw error;
                    const m = String(error?.message ?? error);
                    if (/is not visible/.test(m) && !c.retried) {
                        todo.push({ ...c, retried: true });
                        continue;
                    }
                    skip(m.replace(/^Block at [-0-9, ]+ /, '').slice(0, 200));
                    continue;
                }
                if (r === false) {
                    skip(
                        String(active.output || '')
                            .slice(mark)
                            .trim()
                            .split('\n')
                            .filter(Boolean)
                            .pop()
                            ?.slice(0, 160) || 'could not break it',
                    );
                    continue;
                }
                broke++;
                byBlock[b.name] = (byBlock[b.name] ?? 0) + 1;
            }
            const unfinished = todo.filter(c => !empty(at(active, c.x, c.y, c.z)?.name)).length;
            if (broke) {
                try {
                    const { goals } = await pathfinderModule(),
                        p = active.entity.position;
                    await pickupDrops(active, p.offset(mid.x - p.x, mid.y - p.y, mid.z - p.z), goals, signal, {
                        radius: Math.hypot(X1 - X0 + 1, Y1 - Y0 + 1, Z1 - Z0 + 1) / 2 + 4,
                        ms: 15000,
                        max: 24,
                    });
                } catch (error) {
                    if (signal?.aborted || error?.name === 'AbortError') throw error;
                }
            }
            const after = counts(),
                pickedUp = {};
            for (const [k, n] of Object.entries(after)) if (n > (before[k] ?? 0)) pickedUp[k] = n - (before[k] ?? 0);
            const out = {
                broke,
                byBlock,
                pickedUp,
                skipped: skipped.slice(0, 12),
                ...(skipped.length > 12 ? { moreSkipped: skipped.length - 12 } : {}),
                ...(unfinished ? { unfinished, note: 'Stopped at the ~3 minute limit; call again for the rest.' } : {}),
            };
            if (!broke && skipped.length)
                throw failWith(
                    'nothing_broken',
                    `Broke nothing in that box. First skip: ${skipped[0].block} at ${skipped[0].x},${skipped[0].y},${skipped[0].z}: ${skipped[0].reason}.`,
                    out,
                );
            return out;
        },
        { ...body, required: ['x1', 'y1', 'z1', 'x2', 'y2', 'z2'] },
    );
}
