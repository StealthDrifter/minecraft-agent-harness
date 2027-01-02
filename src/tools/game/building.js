import { abortError, failWith, failureCode, failureFacts, withFailureCode } from './failures.js';
import { NATURAL_TERRAIN, SAFE_DROP, guardBuiltBlocks } from './guards.js';
import { PLACE_LINE_MS, PLACE_MS, requireFunction, untilAbort } from './runtime.js';
import { choice, coords, integer, name, object } from './schema.js';
import { lookAtGoal, noPlacing } from './gathering.js';

const CELL_MS = 30000;

export function createBuilding(ctx) {
    const {
        scaffoldName,
        add,
        at,
        body,
        bridgeApproach,
        bridgeClick,
        cellKey,
        fmt,
        leaveCanopy,
        missingSupport,
        passable,
        pathfinderModule,
        perception,
        placeFailures,
        placeOne,
        placementPlan,
        r2,
        reachBlock,
        removeScaffold,
        replaceable,
        solidSupport,
        standCandidates,
        tooCloseToPlace,
        tower,
        walkTo,
    } = ctx;
    // Supports are filled with a full block: a door, torch or slab cannot hold anything up.
    const supportFiller = (active, block) =>
        active.registry?.blocksByName?.[block]?.boundingBox === 'block' &&
        !/_(door|trapdoor|slab|stairs|fence|fence_gate|pane|wall|sign|carpet|button|pressure_plate)$|^(torch|ladder|lantern)$/.test(
            block,
        )
            ? block
            : scaffoldName(active);
    // Leaves in the way are broken the way a player clears a canopy: from where you stand, break
    // whichever natural leaves block the view of the target, nearest first, then the target itself.
    // Gives up on anything that is not leaves or vines, built by someone, or out of reach.
    async function digThrough(active, target, signal) {
        const sight = perception?.blockSight;
        if (typeof sight !== 'function') return false;
        const reach = requireFunction(perception, 'placementReach')(active);
        const eye = () => active.entity.position.offset(0, active.entity.eyeHeight ?? 1.62, 0);
        const near = p => eye().distanceTo(p.offset(0.5, 0.5, 0.5)) <= reach;
        for (let i = 0; i < 6; i++) {
            if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
            const b = at(active, target.position.x, target.position.y, target.position.z);
            if (!b || b.name !== target.name) return true;
            if (!near(b.position)) return false;
            const view = sight(active, b, reach + 1);
            if (view.visible) {
                await untilAbort(active.dig(b, true), signal);
                continue;
            }
            const o = view.obstruction;
            const ob = o && at(active, o.x, o.y, o.z);
            if (!ob || !/_leaves$|^vine$/.test(ob.name) || ctx.built?.has?.(ob.position) || !near(ob.position))
                return false;
            await untilAbort(active.dig(ob, true), signal);
        }
        const b = at(active, target.position.x, target.position.y, target.position.z);
        return !b || b.name !== target.name;
    }
    async function placeBlock(active, a, signal, opts = {}) {
        if (['air', 'cave_air', 'void_air'].includes(a.block))
            throw failWith('validation', 'Removing a block requires explicit break_block.', {
                reason: 'place cannot remove blocks',
                next: `break_block(${a.x},${a.y},${a.z})`,
                repeat: false,
            });
        const cell = { x: a.x, y: a.y, z: a.z },
            k = cellKey(cell);
        const pos = () => {
            const p = active.entity.position;
            return { x: r2(p.x), y: r2(p.y), z: r2(p.z) };
        };
        const start = pos();
        let movement = { mode: 'none', from: start };
        const fail = (code, reason, next, extra = {}) => {
            const repeat = (placeFailures.get(k) ?? 0) > 0;
            placeFailures.set(k, (placeFailures.get(k) ?? 0) + 1);
            return failWith(
                code,
                `${reason}${repeat ? ' (This cell already failed before; do not repeat the same call.)' : ''} Next: ${next}`,
                { target: cell, reason, next, repeat, movement, ...extra },
            );
        };
        let target = at(active, a.x, a.y, a.z),
            cleared = null,
            doorwayCut = null,
            floorFilled = null;
        // A door over a one-block dip (air, grass or leaf litter on top of solid ground): put a block in the
        // dip first, as a player would, rather than refuse (r172: a door over leaf litter was never placed).
        if (/_door$/.test(a.block) && !opts.noFloorFill) {
            const below = at(active, a.x, a.y - 1, a.z);
            const under = at(active, a.x, a.y - 2, a.z);
            const items = (active.inventory?.items?.() ?? []).map(i => i.name);
            // The usual support block if carried, else any carried full block.
            const filler = [supportFiller(active, a.block), ...items].find(
                n => n && items.includes(n) && supportFiller(active, n) === n && !/_leaves$|_log$/.test(n),
            );
            const carried = Boolean(filler);
            if (
                below &&
                (passable(below) || replaceable.includes(below.name)) &&
                under &&
                solidSupport(under) &&
                !/_leaves$/.test(under.name) &&
                filler &&
                carried
            ) {
                await placeBlock(active, { block: filler, x: a.x, y: a.y - 1, z: a.z }, signal, { noFloorFill: true });
                floorFilled = { x: a.x, y: a.y - 1, z: a.z, block: filler };
                target = at(active, a.x, a.y, a.z) ?? target;
            }
        }
        if (!target)
            throw fail(
                'not_visible_or_range',
                'Target cell is not loaded.',
                'go_to a point nearer the target, then place again',
            );
        // A door put into a wall agents built: break the wall blocks in its two cells first, as a player cuts
        // a doorway. Natural blocks and blocks nobody here placed are left to the checks below.
        if (/_door$/.test(a.block) && target.name !== a.block) {
            const inWay = [a.y, a.y + 1]
                .map(y => at(active, a.x, y, a.z))
                .filter(b => b && !replaceable.includes(b.name) && ctx.built?.has?.(b.position));
            // The door stands on the block below; with nothing solid there it would not go in, and the wall
            // would be left with a hole. Say so before breaking anything.
            const below = at(active, a.x, a.y - 1, a.z);
            if (inWay.length && below && (!solidSupport(below) || /_leaves$/.test(below.name)))
                throw fail(
                    'no_support',
                    `A door must stand on a solid block, and ${a.x},${a.y - 1},${a.z} below this spot holds ${below.name}, so no doorway was cut.`,
                    `place(${a.x},${a.y - 1},${a.z},<a full block>), then place the door here again; or pick a wall spot with solid ground under it`,
                    { observed: target.name, below: { x: a.x, y: a.y - 1, z: a.z, block: below.name } },
                );
            // Reached and dug the way break_block does it: any open face within reach will do.
            const faceSeen = blk =>
                blk &&
                active.entity.position.distanceTo(blk.position) <= 5 &&
                (perception.isBlockFaceVisible ?? requireFunction(perception, 'isBlockVisible'))(active, blk, 4.5);
            const fresh = b => at(active, b.position.x, b.position.y, b.position.z) ?? b;
            const approach = async b => {
                const { goals, Movements } = await pathfinderModule();
                const onAbort = () => {
                    try {
                        active.pathfinder.setGoal(null);
                        active.pathfinder.stop();
                    } catch {}
                };
                signal?.addEventListener('abort', onAbort, { once: true });
                try {
                    // Walk only: no pillars or bridges left behind, and no digging down into the ground.
                    const moves = noPlacing(new Movements(active));
                    moves.canDig = false;
                    active.pathfinder.setMovements(moves);
                    await ctx.withDeadline(active, active.pathfinder.goto(lookAtGoal(goals, b, active.world)), 20000);
                } catch (error) {
                    if (signal?.aborted || error?.name === 'AbortError') throw signal?.reason ?? error;
                } finally {
                    signal?.removeEventListener('abort', onAbort);
                }
            };
            for (const b of inWay) {
                try {
                    let r = b;
                    if (!faceSeen(r)) {
                        await approach(b);
                        r = fresh(b);
                    }
                    // Up on a roof with no walkable way down: jump off an edge you can survive, as place
                    // does, then try again from the ground.
                    if (
                        !faceSeen(r) &&
                        b.position.y < Math.floor(active.entity.position.y) - SAFE_DROP &&
                        (await ctx.stepDown?.(active, signal))
                    ) {
                        r = fresh(b);
                        if (!faceSeen(r)) await approach(b);
                        r = fresh(b);
                    }
                    if (!faceSeen(r)) throw new Error('no spot with a view of it could be reached');
                    await untilAbort(active.dig(r, true), signal);
                } catch (error) {
                    if (signal?.aborted || error?.name === 'AbortError') throw error;
                    throw fail(
                        'occupied_target',
                        `Cutting a doorway failed: could not break the built ${b.name} at ${b.position.x},${b.position.y},${b.position.z} (${String(error?.message ?? error).slice(0, 100)}).`,
                        `break_block(${b.position.x},${b.position.y},${b.position.z}), then place the door again`,
                        { observed: b.name },
                    );
                }
                (doorwayCut ??= []).push({ x: b.position.x, y: b.position.y, z: b.position.z, block: b.name });
            }
            if (doorwayCut) target = at(active, a.x, a.y, a.z) ?? target;
        }
        if (!replaceable.includes(target.name) && target.name !== a.block && NATURAL_TERRAIN.test(target.name)) {
            // Buried under more ground (a guessed height): say where the surface is instead of digging down.
            const above = at(active, a.x, a.y + 1, a.z);
            if (solidSupport(above) && !/leaves/.test(above.name)) {
                let top = a.y + 1;
                while (top < a.y + 40 && solidSupport(at(active, a.x, top + 1, a.z))) top++;
                const natural = NATURAL_TERRAIN.test(above.name);
                throw fail(
                    'occupied_target',
                    natural
                        ? `${a.x},${a.y},${a.z} is inside the ground (${target.name}, with ${above.name} above it). The ground surface there is at y=${top}, so y=${top + 1} would sit on the ground.`
                        : `${a.x},${a.y},${a.z} already holds solid ${target.name}, covered by ${above.name} at y=${a.y + 1}; it already supports what is on it. The solid column there tops out at y=${top}, so y=${top + 1} is the next free cell.`,
                    `place(${a.x},${top + 1},${a.z},${a.block})`,
                    { observed: target.name, surfaceY: top },
                );
            }
            try {
                if (!/_leaves$/.test(target.name) || !(await digThrough(active, target, signal))) {
                    let reachError = null;
                    try {
                        const b = await reachBlock(active, target, signal);
                        await untilAbort(active.dig(b, true), signal);
                    } catch (error) {
                        reachError = error;
                    }
                    // The walk toward leaves often ends right under them, still without a view.
                    if (reachError && !(/_leaves$/.test(target.name) && (await digThrough(active, target, signal))))
                        throw reachError;
                }
            } catch (error) {
                if (signal?.aborted || error?.name === 'AbortError') throw error;
                throw fail(
                    'occupied_target',
                    `Target holds natural ${target.name} and clearing it failed: ${String(error?.message ?? error).slice(0, 120)}.`,
                    `break_block(${a.x},${a.y},${a.z}), then place again`,
                    { observed: target.name },
                );
            }
            cleared = target.name;
            target = at(active, a.x, a.y, a.z) ?? target;
        }
        if (!replaceable.includes(target.name)) {
            if (target.name === a.block) {
                placeFailures.delete(k);
                return { placed: cell, alreadyPresent: true, movement };
            }
            // A door fills two cells; name both that are in the way so one fix is enough.
            const upper = /_door$/.test(a.block) ? at(active, a.x, a.y + 1, a.z) : null;
            const upperBlocked = upper && !replaceable.includes(upper.name);
            throw fail(
                'occupied_target',
                `Target is occupied by ${target.name}.${upperBlocked ? ` ${a.block} is two blocks tall and ${a.x},${a.y + 1},${a.z} above holds ${upper.name} too.` : ''}`,
                upperBlocked
                    ? `break_block(${a.x},${a.y},${a.z}) and break_block(${a.x},${a.y + 1},${a.z}) if they are your own blocks, then place the door; or choose another spot`
                    : `choose another cell, or break_block(${a.x},${a.y},${a.z}) only if it is your own block`,
                { observed: target.name, ...(upperBlocked ? { above: upper.name } : {}) },
            );
        }
        // Natural leaves between you and a support face are broken, as a player would, rather than
        // walking off to look for another view.
        const leafBlocking = error => {
            const o = failureFacts.get(error)?.obstruction;
            const ob = o && at(active, o.x, o.y, o.z);
            return failureCode(error) === 'occluded' &&
                ob &&
                /_leaves$|^vine$/.test(ob.name) &&
                !ctx.built?.has?.(ob.position)
                ? ob
                : null;
        };
        let ready = null;
        if (!tooCloseToPlace(active.entity.position, cell)) {
            for (let tries = 0; tries < 4 && !ready; tries++) {
                try {
                    ready = placementPlan(active, a);
                } catch (error) {
                    const ob = leafBlocking(error);
                    if (!ob || !(await digThrough(active, ob, signal))) break;
                    cleared = cleared ?? ob.name;
                }
            }
        }
        // Standing in a tree canopy (e.g. spawned on one) with the target well below: climb down first,
        // as go_to and gather do, so the walk starts from the ground.
        if (!ready && a.y < active.entity.position.y - 2) await leaveCanopy(active, signal);
        const scaffolded = [];
        let bridgeTried = null;
        const bridge = async () => {
            let b;
            try {
                b = await bridgeApproach(active, cell, signal);
            } catch (error) {
                active.setControlState('sneak', false);
                if (signal?.aborted || error?.name === 'AbortError') throw error;
                movement = { mode: 'bridge', from: start, stoppedAt: pos() };
                throw fail(
                    'approach_failed',
                    `Moving onto the block beside the target to bridge from failed: ${String(error?.message ?? error).slice(0, 160)}.`,
                    'observe_world, then place again from where you are',
                );
            }
            bridgeTried = b;
            if (!b.chosen) return null;
            movement = {
                mode: 'bridge',
                from: start,
                stand: b.chosen.stand,
                face: b.chosen.side,
                walkMs: b.walkMs,
                fromEdge: b.fromEdge,
                stoppedAt: pos(),
            };
            let placed;
            try {
                placed = await bridgeClick(active, a, b.chosen);
            } catch (error) {
                if (signal?.aborted || error?.name === 'AbortError') throw error;
                const code = failureCode(error);
                throw fail(
                    code === 'unknown' ? 'action_failed' : code,
                    String(error?.message ?? error),
                    code === 'missing_item' ? 'use a block name you can place' : 'observe_world, then place again',
                );
            }
            placeFailures.delete(k);
            return {
                ...placed,
                movement,
                ...(cleared ? { cleared } : {}),
                ...(doorwayCut ? { doorwayCut } : {}),
                ...(floorFilled ? { floorFilled } : {}),
            };
        };
        if (!ready) {
            const { supports, candidates } = standCandidates(active, cell);
            if (!supports) {
                const ms = missingSupport(active, cell);
                let groundY = null;
                for (let y = cell.y - 1; y >= cell.y - 32; y--) {
                    const b = at(active, cell.x, y, cell.z);
                    if (!b) break;
                    if (solidSupport(b) && !/leaves/.test(b.name)) {
                        groundY = y;
                        break;
                    }
                }
                const gap = groundY != null ? cell.y - groundY - 1 : null;
                const filler = supportFiller(active, a.block);
                // A target floating over ground is usually the top of a wall or pillar: offer the whole
                // column from the ground up rather than one block, which only moves the gap up by one.
                const column =
                    gap != null && gap >= 2 && gap <= 16
                        ? `place_line(${cell.x},${groundY + 1},${cell.z},${filler},axis=y,count=${gap})`
                        : null;
                const chain = ms?.placeFirst
                    ? `${ms.blocksNeeded > 1 ? `${ms.blocksNeeded} support blocks in a row, starting with ` : ''}${fmt(filler, ms.placeFirst)}`
                    : null;
                const options = [
                    column && `${column} fills the ${gap} empty cells between the ground (y=${groundY}) and it`,
                    chain && (column ? `or ${chain}` : `it needs ${chain}`),
                ].filter(Boolean);
                throw fail(
                    'no_support',
                    `No solid block touches ${k}${options.length ? `: ${options.join('; ')}` : ''}.`,
                    column ?? (ms?.placeFirst ? fmt(filler, ms.placeFirst) : 'observe_world'),
                    { missingSupport: ms, ...(groundY != null ? { groundY } : {}) },
                );
            }
            const overDrop = ![1, 2, 3].some(dy => solidSupport(at(active, cell.x, cell.y - dy, cell.z)));
            if (overDrop || !candidates.length) {
                const done = await bridge();
                if (done) return done;
            }
            if (!candidates.length)
                throw fail(
                    'no_stand_spot',
                    'No spot within 5 blocks has a clear, in-reach view of a support face of this cell, and there is no block beside it at the same level that you can walk onto to bridge from.',
                    `place a support on another side of the target, e.g. ${fmt(a.block, missingSupport(active, cell).placeFirst)}`,
                );
            const { Movements, goals } = await pathfinderModule();
            const plain = new Movements(active);
            guardBuiltBlocks(active, plain);
            plain.allowFreeMotion = false;
            const scafName = scaffoldName(active);
            const scafId = active.registry?.itemsByName?.[scafName]?.id;
            const checked = [];
            let chosen = null,
                moves = null,
                mode = null,
                scafShort = null;
            const pick = (list, m, label) => {
                for (const c of list) {
                    if (signal?.aborted) throw abortError('Tool cancelled');
                    const r = active.pathfinder.getPathTo(m, new goals.GoalBlock(c.stand.x, c.stand.y, c.stand.z), 250);
                    checked.push({ stand: c.stand, via: label, status: r?.status });
                    if (r?.status === 'success')
                        return {
                            ...c,
                            pathLength: r.path?.length ?? null,
                            placesScaffold: (r.path ?? []).reduce((n, s) => n + (s.toPlace?.length ?? 0), 0),
                        };
                }
                return null;
            };
            chosen = pick(candidates.filter(c => c.standable).slice(0, 6), plain, 'walk');
            if (chosen) {
                moves = plain;
                mode = chosen.stand.y > Math.floor(start.y) ? 'climb' : 'walk';
            } else if (scafId != null) {
                const towers = [];
                // A tower needs one scaffold block per level; offer only towers the inventory can finish.
                const scafHave =
                    active.game?.gameMode === 'creative'
                        ? Infinity
                        : active.inventory
                              .items()
                              .filter(i => i.name === scafName)
                              .reduce((n, i) => n + i.count, 0) - (scafName === a.block ? 1 : 0);
                let tooTall = 0;
                for (const c of candidates.filter(c => !c.standable)) {
                    let g = c.stand.y - 1,
                        clear = true;
                    while (g > c.stand.y - 8 && passable(at(active, c.stand.x, g, c.stand.z))) g--;
                    const ground = at(active, c.stand.x, g, c.stand.z);
                    if (!solidSupport(ground)) continue;
                    for (let yy = g + 1; yy <= c.stand.y + 1; yy++)
                        if (!passable(at(active, c.stand.x, yy, c.stand.z))) clear = false;
                    if (clear && c.stand.y - g - 1 > scafHave) tooTall++;
                    else if (clear)
                        towers.push({
                            ...c,
                            base: { x: c.stand.x, y: g + 1, z: c.stand.z },
                            height: c.stand.y - g - 1,
                        });
                }
                towers.sort((x, y) => x.height - y.height || x.move - y.move);
                const base = pick(
                    towers.slice(0, 6).map(t => ({ ...t, stand: t.base, tower: t })),
                    plain,
                    'scaffold',
                );
                if (base) {
                    chosen = {
                        ...base.tower,
                        pathLength: base.pathLength,
                        towerBase: base.tower.base,
                        scaffold: scafName,
                    };
                    moves = plain;
                    mode = 'scaffold';
                }
                if (!base && tooTall)
                    scafShort = `${tooTall} spot(s) need a taller ${scafName} tower than the ${scafHave} ${scafName} you carry`;
            }
            if (!chosen && !bridgeTried) {
                const done = await bridge();
                if (done) return done;
            }
            // Up on something you built with no walkable way down to a cell well below: jump off an edge
            // you can survive, then plan again from the ground.
            if (!chosen && !opts.steppedDown && cell.y < Math.floor(start.y) - SAFE_DROP) {
                const down = await ctx.stepDown?.(active, signal);
                if (down) {
                    const again = await placeBlock(active, a, signal, { ...opts, steppedDown: down });
                    return { ...again, movement: { ...again.movement, jumpedDown: down } };
                }
            }
            if (!chosen) {
                const c = candidates[0];
                const why = checked.length
                    ? `none of the ${checked.length} nearest could be reached by walking or by a scaffold tower`
                    : 'all of them are in mid-air with no ground within 8 blocks below to stand on or tower up from';
                const br =
                    (bridgeTried?.unreachable
                        ? `; bridging from the block beside it also failed (no walkable route onto it)`
                        : '') + (scafShort ? `; ${scafShort}` : '');
                throw fail(
                    'no_path',
                    `Found ${candidates.length} spot(s) with a clear view of a support face, but ${why}${br}. Built blocks are never broken.`,
                    `go_to(${c.stand.x},${c.stand.y},${c.stand.z}) to get closer, or place a step block near the target`,
                    { checked: checked.slice(0, 6) },
                );
            }
            const t0 = Date.now();
            try {
                if (mode === 'scaffold') {
                    if (
                        active.game?.gameMode === 'creative' &&
                        !active.inventory.findInventoryItem(scafName) &&
                        active.creative?.setInventorySlot
                    ) {
                        const Item = (await import('prismarine-item')).default(active.registry ?? active.version);
                        await active.creative.setInventorySlot(43, new Item(scafId, 64));
                    }
                    await walkTo(active, { stand: chosen.towerBase }, plain, signal);
                    await tower(active, chosen, signal, scaffolded);
                } else await walkTo(active, chosen, moves, signal);
            } catch (error) {
                if (signal?.aborted) {
                    throw signal.reason ?? abortError('Tool cancelled');
                }
                movement = {
                    mode,
                    from: start,
                    stand: chosen.stand,
                    stoppedAt: pos(),
                    walkMs: Date.now() - t0,
                    scaffoldPlaced: scaffolded.length,
                };
                const cleanup = scaffolded.length ? await removeScaffold(active, scaffolded, cell) : null;
                if (cleanup) ((movement.scaffoldRemoved = cleanup.removed), (movement.scaffoldLeft = cleanup.left));
                throw fail(
                    'approach_failed',
                    `Moving (${mode}) to ${cellKey(chosen.stand)} failed: ${String(error?.message ?? error).slice(0, 160)}.`,
                    'observe_world, then place again from where you are',
                );
            }
            movement = {
                mode,
                from: start,
                stand: chosen.stand,
                face: chosen.face,
                faceDistance: chosen.faceDistance,
                pathLength: chosen.pathLength,
                walkMs: Date.now() - t0,
                stoppedAt: pos(),
                scaffoldPlaced: scaffolded.length,
            };
        }
        let placed, placeError;
        try {
            // Natural leaves between you and the support face are broken, as a player would, then
            // the placement is tried again from the same spot.
            for (let tries = 0; ; tries++) {
                try {
                    placed = await placeOne(active, a);
                    break;
                } catch (error) {
                    const ob = leafBlocking(error);
                    if (tries >= 3 || !ob || !(await digThrough(active, ob, signal))) throw error;
                    cleared = cleared ?? ob.name;
                }
            }
            if (placed === false) {
                const tail = (active.output || 'Placement failed.').trim().split('\n').pop();
                placeError = withFailureCode(
                    new Error(tail),
                    /^Don't have any [a-z0-9_]+ to place\.$/.test(tail) ? 'missing_item' : 'action_failed',
                );
            }
        } catch (error) {
            placeError = error;
        }
        // place_box keeps a tower up for the cells after this one (a player roofing from a pillar)
        // and removes it when the box is done.
        if (scaffolded.length && Array.isArray(opts.keepScaffold) && !placeError) {
            opts.keepScaffold.push(...scaffolded);
            movement.scaffoldKept = scaffolded.length;
        } else if (scaffolded.length) {
            const cleanup = signal?.aborted
                ? { removed: 0, left: scaffolded.map(c => ({ ...c, reason: 'action aborted' })) }
                : await removeScaffold(active, scaffolded, cell);
            movement.scaffoldRemoved = cleanup.removed;
            movement.scaffoldLeft = cleanup.left;
        }
        if (placeError) {
            if (signal?.aborted || placeError?.name === 'AbortError') throw placeError;
            const code = failureCode(placeError);
            const facts = failureFacts.get(placeError) ?? {};
            // A door refused for the air under it needs that cell filled, with a full block, and then
            // the door again in the same spot (the doorway the agent chose).
            const next =
                code === 'no_support' && facts.below
                    ? `${fmt(supportFiller(active, a.block), facts.below)}, then place the ${a.block} at ${k} again`
                    : code === 'no_support'
                      ? fmt(supportFiller(active, a.block), missingSupport(active, cell).placeFirst)
                      : code === 'placement_unconfirmed'
                        ? 'observe_world to check the cell before placing again'
                        : code === 'missing_item'
                          ? 'use a block name you can place'
                          : 'observe_world, then place again';
            throw fail(
                code === 'unknown' ? 'action_failed' : code,
                String(placeError.message).split(' Suggested spot')[0],
                next,
                { ...facts, ...(code === 'no_support' ? { missingSupport: missingSupport(active, cell) } : {}) },
            );
        }
        placeFailures.delete(k);
        return {
            ...placed,
            movement,
            ...(cleared ? { cleared } : {}),
            ...(doorwayCut ? { doorwayCut } : {}),
            ...(floorFilled ? { floorFilled } : {}),
        };
    }
    add(
        'place',
        'Place one block at (x,y,z). Moves you first if needed: walks or climbs, or builds a temporary scaffold tower (from dirt, cobblestone or planks you carry), to a spot within reach with a clear view of a solid neighbouring face; over a drop (e.g. building a bridge out from an edge) it stands on the block beside the target, sneaks to its edge and places against its side, like a player bridging; then makes ONE placement attempt and removes the scaffolding it built. If the cell holds natural terrain (grass, dirt, stone, sand, leaves...) it mines that out first; built blocks are never removed, except that a door placed into a wall agents built first breaks the wall blocks in its two cells (doorwayCut), as a player cuts a doorway. Result reports the movement taken (none/walk/climb/scaffold). Failures return code, reason, next (a suggested call), repeat (this cell failed before) and, for no_support, missingSupport (which block to place first).',
        { ...coords, block: name },
        (a, { bot: active, signal }) => placeBlock(active, a, signal),
        { ...body, required: ['x', 'y', 'z', 'block'] },
    );
    add(
        'place_line',
        'Batch of place calls: up to 64 identical blocks in a straight line from (x,y,z) stepping +1 along axis (negative count steps -1). Each cell is one place() (same movement and scaffolding rules); cells already holding this block are left as they are and listed under alreadyThere; a cell that fails is skipped and the line continues (stops after 6 failures in a row). Failures are listed with reason and next step.',
        { block: name, ...coords, axis: choice(['x', 'y', 'z']), count: integer(-64, 64) },
        async (a, { bot: active, signal, deadline }) => {
            const n = Math.abs(a.count),
                step = Math.sign(a.count) || 1;
            if (!n) throw withFailureCode(new Error('count must be non-zero.'), 'validation');
            const placed = [],
                alreadyThere = [],
                moves = {},
                failures = [];
            let failure = null,
                stoppedEarly = null,
                streak = 0;
            const end = Number.isFinite(deadline) ? deadline : Date.now() + PLACE_LINE_MS;
            const softEnd = end - Math.min(PLACE_MS, (end - Date.now()) / 2);
            for (let i = 0; i < n; i++) {
                if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                if (i > 0 && Date.now() > softEnd) {
                    stoppedEarly = 'deadline_margin';
                    break;
                }
                const pos = { x: a.x, y: a.y, z: a.z, [a.axis]: a[a.axis] + i * step };
                try {
                    const r = await placeBlock(active, { block: a.block, ...pos }, signal);
                    if (r.alreadyPresent) alreadyThere.push(pos);
                    else placed.push(pos);
                    moves[r.movement.mode] = (moves[r.movement.mode] ?? 0) + 1;
                } catch (error) {
                    if (signal?.aborted || error?.name === 'AbortError') throw error;
                    const f = {
                        at: pos,
                        code: failureCode(error),
                        ...(failureFacts.get(error) ?? { reason: String(error?.message ?? error) }),
                    };
                    failures.push(f);
                    failure ??= f;
                    if (++streak >= 6) {
                        stoppedEarly = 'six_failures_in_a_row';
                        break;
                    }
                    continue;
                }
                streak = 0;
            }
            const brief = f => ({
                at: f.at,
                code: f.code,
                reason: f.reason,
                next: f.next,
                ...(f.missingSupport ? { missingSupport: f.missingSupport } : {}),
            });
            const summary = {
                placed,
                placedCount: placed.length,
                alreadyThere,
                requested: n,
                movements: moves,
                failedCount: failures.length,
                ...(failures.length ? { failures: failures.slice(0, 10).map(brief), firstFailure: failure } : {}),
                notAttempted: n - placed.length - alreadyThere.length - failures.length,
                ...(alreadyThere.length === n
                    ? { note: `All ${n} cells already hold ${a.block}; this line is already built.` }
                    : {}),
                ...(stoppedEarly ? { stoppedEarly, next: 'call place_line again for the remaining cells' } : {}),
            };
            if (!placed.length && failure)
                throw failWith(
                    failure.code === 'unknown' ? 'action_failed' : failure.code,
                    `No blocks placed; ${failures.length} cell(s) failed. First at ${cellKey(failure.at)}: ${failure.reason} Next: ${failure.next}`,
                    summary,
                );
            return summary;
        },
        { ...body, required: ['block', 'x', 'y', 'z', 'axis', 'count'] },
    );
    // The usual way to get through a night or away from a mob crowd with nothing but one block: dig three
    // blocks straight down into natural ground and seal the opening above your head.
    // Dig three blocks straight down into natural ground and seal the opening above your head: the shelter tool,
    // and flee's way out when there are no blocks to climb on (sealFromDrops: seal with what the digging gave).
    async function digIn(active, signal, { sealFromDrops = false } = {}) {
        // Come to a stop first: straight out of a sprint you slide on and can jump a block, and the hole ends up
        // dug beside you (probe r191).
        active.clearControlStates?.();
        for (let i = 0; i < 12; i++) {
            const v = active.entity.velocity;
            if (active.entity.onGround !== false && (!v || Math.hypot(v.x, v.z) < 0.02)) break;
            await new Promise(r => setTimeout(r, 100));
        }
        const p = active.entity.position;
        const x = Math.floor(p.x),
            z = Math.floor(p.z),
            y = Math.floor(p.y + 0.01);
        const solid = b => b?.boundingBox === 'block';
        const wet = b => /water|lava/.test(b?.name ?? '');
        const diggable = b =>
            solid(b) && NATURAL_TERRAIN.test(b.name) && !/leaves/.test(b.name) && !ctx.built?.has?.(b.position);
        const where = (b, yy) => `${b?.name ?? 'nothing'} at ${x},${yy},${z}`;
        for (const yy of [y - 1, y - 2, y - 3])
            if (!diggable(at(active, x, yy, z)))
                throw failWith(
                    'no_support',
                    `Cannot dig in here: ${where(at(active, x, yy, z), yy)} is not plain natural ground. Move onto open dirt or stone first.`,
                );
        const floor = at(active, x, y - 4, z);
        if (!solid(floor) || wet(floor))
            throw failWith(
                'drop_ahead',
                `Cannot dig in here: under the hole would be ${where(floor, y - 4)} (a cave or water), not a floor. Move a few blocks and try again.`,
            );
        for (const yy of [y - 2, y - 3])
            for (const [dx, dz] of [
                [1, 0],
                [-1, 0],
                [0, 1],
                [0, -1],
            ]) {
                const w = at(active, x + dx, yy, z + dz);
                if (!solid(w) || wet(w))
                    throw failWith(
                        'no_support',
                        `Cannot dig in here: the pocket would open sideways onto ${w?.name ?? 'nothing'} at ${x + dx},${yy},${z + dz}. Move onto solid ground and try again.`,
                    );
            }
        const sealWith = () =>
            (active.inventory?.items?.() ?? []).find(i =>
                /^(dirt|cobblestone|cobbled_deepslate|stone|andesite|diorite|granite|tuff|netherrack|.*_planks|sandstone|deepslate)$/.test(
                    i.name,
                ),
            );
        // Dirt, grass and sand give back a block you can seal with as you drop into the hole.
        const givesBack = /^(dirt|grass_block|coarse_dirt|rooted_dirt|podzol|mycelium|sand|red_sand|gravel)$/.test(
            at(active, x, y - 1, z)?.name ?? '',
        );
        if (!sealWith() && !(sealFromDrops && givesBack))
            throw failWith(
                'missing_item',
                'You carry no block to seal the opening with (dirt, cobblestone, planks...). Get one first; digging here also gives you dirt or stone.',
            );
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        // Step to the middle of the block first: standing over its edge, you stay up on the next one when the
        // block under you goes (probe r190: dug three and was still two above the bottom).
        const V = active.entity.position.constructor;
        for (let i = 0; i < 15; i++) {
            const q = active.entity.position;
            if (Math.abs(x + 0.5 - q.x) < 0.2 && Math.abs(z + 0.5 - q.z) < 0.2) break;
            await active.lookAt?.(new V(x + 0.5, q.y + (active.entity.eyeHeight ?? 1.62), z + 0.5), true);
            active.setControlState?.('forward', true);
            await sleep(60);
            active.setControlState?.('forward', false);
            await sleep(40);
        }
        for (const yy of [y - 1, y - 2, y - 3]) {
            if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
            const b = at(active, x, yy, z);
            const tool = active.pathfinder?.bestHarvestTool?.(b);
            if (tool) await active.equip(tool, 'hand');
            await untilAbort(active.dig(b, true), signal);
            for (let i = 0; i < 20 && Math.floor(active.entity.position.y + 0.01) > yy; i++) await sleep(100);
            if (!sealWith()) await sleep(250);
        }
        // Let the fall finish: sealing while your head is still in the opening fails (probe r189).
        for (let i = 0; i < 20 && !(active.entity.position.y <= y - 3 + 0.05 && active.entity.onGround !== false); i++)
            await sleep(100);
        const fy = Math.floor(active.entity.position.y + 0.01);
        if (fy > y - 3)
            throw failWith(
                'action_failed',
                `Dug the hole at ${x},${y - 3}..${y - 1},${z} but you did not drop into it (you are at ${Math.round(active.entity.position.x * 10) / 10},${fy},${Math.round(active.entity.position.z * 10) / 10}). Try again.`,
            );
        const item = sealWith();
        if (!item)
            throw failWith('missing_item', 'You are in the hole but have no block left to seal the opening above you.');
        try {
            await placeBlock(active, { block: item.name, x, y: y - 1, z }, signal);
        } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError') throw error;
            throw failWith(
                failureCode(error) ?? 'action_failed',
                `You are down the hole at y=${fy} but sealing the opening at ${x},${y - 1},${z} failed: ${String(error?.message ?? error).slice(0, 160)}`,
            );
        }
        return {
            sheltered: true,
            at: { x, y: fy, z },
            sealedWith: item.name,
            seal: { x, y: y - 1, z },
            note: 'You are in a closed pocket 3 blocks down. return_to_surface gets you out.',
        };
    }
    ctx.digIn = digIn;
    add(
        'shelter',
        'Dig 3 blocks straight down into the natural ground where you stand and seal the opening above your head with one block from your inventory (dirt, cobblestone, planks...), leaving you safe in a closed pocket, e.g. for the night or to escape mobs. Needs plain dirt/stone under you with no cave below. Get out later with return_to_surface.',
        {},
        (_a, { bot: active, signal }) => digIn(active, signal),
        body,
    );
    add(
        'place_box',
        'Build a box of one block type between corners (x1,y1,z1) and (x2,y2,z2), up to 160 blocks per call. shape "walls" builds the four side walls (no floor or roof), e.g. the walls of a house; "hollow" adds a floor and roof; "solid" fills the whole box (a platform, pillar or wall). Each cell is one place() (same movement and scaffolding rules), done bottom layer first, nearest first, so lower blocks support higher ones; cells already holding the block are skipped; cells listed in leave_open (e.g. a doorway) stay empty; cells holding logs or built blocks are left as they are and reported (natural terrain such as dirt, grass and leaves is cleared first). Pick a clear site: y1 is usually the ground level you stand on. On a slope, cells inside natural ground count as filled by it (groundFilled) and gaps under the bottom layer are filled as a foundation (up to 6 blocks deep under walls, 2 otherwise), so the box follows the ground. Stops when you run out of the block or time runs out and reports what is left, so call it again with the same box to continue.',
        {
            block: name,
            x1: coords.x,
            y1: coords.y,
            z1: coords.z,
            x2: coords.x,
            y2: coords.y,
            z2: coords.z,
            shape: choice(['walls', 'hollow', 'solid']),
            leave_open: { type: 'array', minItems: 0, maxItems: 16, items: object(coords) },
        },
        async (a, { bot: active, signal, deadline }) => {
            const lo = k => Math.min(a[`${k}1`], a[`${k}2`]),
                hi = k => Math.max(a[`${k}1`], a[`${k}2`]);
            const [x0, y0, z0, x1, y1, z1] = [lo('x'), lo('y'), lo('z'), hi('x'), hi('y'), hi('z')];
            const open = new Set((a.leave_open ?? []).map(cellKey));
            const cells = [];
            for (let y = y0; y <= y1; y++)
                for (let x = x0; x <= x1; x++)
                    for (let z = z0; z <= z1; z++) {
                        const side = x === x0 || x === x1 || z === z0 || z === z1;
                        const cap = y === y0 || y === y1;
                        if (a.shape === 'walls' && !side) continue;
                        if (a.shape === 'hollow' && !side && !cap) continue;
                        if (!open.has(cellKey({ x, y, z }))) cells.push({ x, y, z });
                    }
            if (cells.length > 160)
                throw failWith(
                    'validation',
                    `That box has ${cells.length} cells to fill; the limit is 160 per call. Split it into smaller boxes (e.g. one wall or a few layers at a time).`,
                    { cells: cells.length },
                );
            // Cells holding something place() will not clear (logs, built blocks, chests...) are left
            // alone up front and reported, instead of costing a slow failed attempt each.
            const obstructed = [];
            // A cell that is part of the ground (natural solid block resting on more solid ground) is
            // already filled: on a slope the box's bottom follows the ground instead of digging it out.
            const buried = c => {
                const b = at(active, c.x, c.y, c.z),
                    below = at(active, c.x, c.y - 1, c.z);
                return (
                    b &&
                    NATURAL_TERRAIN.test(b.name) &&
                    !/leaves/.test(b.name) &&
                    solidSupport(b) &&
                    below &&
                    solidSupport(below)
                );
            };
            const surfaceAt = (x, z) => {
                for (let y = y0; y <= y0 + 24; y++) {
                    const b = at(active, x, y, z);
                    if (!b) return null;
                    if (!solidSupport(b) || /leaves/.test(b.name)) return y - 1;
                }
                return null;
            };
            // On a slope the box's bottom follows the ground, as a player's wall would: cells inside
            // natural ground are already filled by it and are skipped. Only a box that is underground
            // everywhere is refused.
            const groundFilled = cells.filter(buried);
            if (cells.length && groundFilled.length === cells.length) {
                const tops = [
                    [x0, z0],
                    [x1, z0],
                    [x0, z1],
                    [x1, z1],
                ]
                    .map(([x, z]) => surfaceAt(x, z))
                    .filter(Number.isFinite);
                const lo = Math.min(...tops),
                    hi = Math.max(...tops);
                throw failWith(
                    'occupied_target',
                    `The whole box is underground: all ${cells.length} cells are inside solid ground.` +
                        (tops.length
                            ? ` The surface here is at y=${lo === hi ? lo : `${lo}..${hi}`}; start at y1=${lo + 1} or above.`
                            : ' Pick a y1 one above the ground you stand on.'),
                    { buried: cells.length, ...(tops.length ? { surfaceY: { min: lo, max: hi } } : {}) },
                );
            }
            for (let i = cells.length - 1; i >= 0; i--) {
                if (buried(cells[i])) {
                    cells.splice(i, 1);
                    continue;
                }
                const b = at(active, cells[i].x, cells[i].y, cells[i].z);
                // Natural terrain, leaves included, is cleared by place() the way a player breaks leaves
                // overhanging a roof; logs and built blocks are left alone and reported.
                if (b && b.name !== a.block && !replaceable.includes(b.name) && !NATURAL_TERRAIN.test(b.name)) {
                    obstructed.push({ at: cells[i], block: b.name });
                    cells.splice(i, 1);
                }
            }
            // Building inside what a teammate built is nearly always a mix-up of sites; say whose it is.
            const me = active.username;
            const theirs = obstructed.filter(o => {
                const by = ctx.built?.builder?.(o.at);
                return by && by !== me;
            });
            if (theirs.length) {
                const names = [...new Set(theirs.map(o => ctx.built.builder(o.at)))];
                const xs = theirs.map(o => o.at.x),
                    zs = theirs.map(o => o.at.z);
                throw failWith(
                    'occupied_target',
                    `This box overlaps what ${names.join(' and ')} built: ${theirs.length} of its cells hold their ${[...new Set(theirs.map(o => o.block))].slice(0, 3).join(', ')} (x ${Math.min(...xs)}..${Math.max(...xs)}, z ${Math.min(...zs)}..${Math.max(...zs)}). Pick a site beside it that does not touch it.`,
                    { builtBy: names, overlap: theirs.slice(0, 6).map(o => o.at) },
                );
            }
            // The same mix-up with the same block: a teammate's planks in this box's cells look already
            // done, and the new wall cuts through their room (r66: two overlapping houses). New cells
            // strictly inside a teammate's structure, below its top layer, mean a different site;
            // finishing their walls (cells on its edge) or roofing it (its top layer) is help and allowed.
            if (ctx.built?.areaOf) {
                const mates = new Set();
                for (const c of cells) {
                    const by = at(active, c.x, c.y, c.z)?.name === a.block ? ctx.built.builder?.(c) : null;
                    if (by && by !== me) mates.add(by);
                }
                for (const who of mates) {
                    const area = ctx.built.areaOf(who);
                    if (!area) continue;
                    const inside = cells.filter(
                        c =>
                            at(active, c.x, c.y, c.z)?.name !== a.block &&
                            c.x > area.from.x &&
                            c.x < area.to.x &&
                            c.z > area.from.z &&
                            c.z < area.to.z &&
                            c.y >= area.from.y &&
                            c.y < area.to.y,
                    );
                    if (inside.length)
                        throw failWith(
                            'occupied_target',
                            `This box cuts through what ${who} built (x ${area.from.x}..${area.to.x}, z ${area.from.z}..${area.to.z}): ${inside.length} of its new cells would go inside their structure (first at ${cellKey(inside[0])}). To help ${who}, use the same box as their walls; otherwise pick a site beside it that does not touch it.`,
                            { builtBy: [who], area: { from: area.from, to: area.to }, inside: inside.slice(0, 6) },
                        );
                }
            }
            if (obstructed.length && obstructed.length * 2 > obstructed.length + cells.length)
                throw failWith(
                    'occupied_target',
                    `${obstructed.length} of the box's ${obstructed.length + cells.length} cells already hold other blocks (${[...new Set(obstructed.map(o => o.block))].slice(0, 4).join(', ')}). Build on a clear site, or break those first.`,
                    { obstructed: obstructed.slice(0, 8) },
                );
            // On uneven ground, fill gaps under the bottom layer with the same block,
            // the way a player lays a foundation on the low side of a slope.
            const foundation = [];
            const lowest = new Map();
            for (const c of cells) {
                const k = `${c.x},${c.z}`;
                if (!lowest.has(k) || lowest.get(k).y > c.y) lowest.set(k, c);
            }
            // Only a box standing on the ground gets one: a roof or upper floor over walls must not fill
            // the room below it. A walls box has no cells over a room, so its bottom ring always gets one,
            // even when it was started a block or two above flat ground and touches it nowhere.
            // A box any of whose bottom cells rests on something built is a roof or upper floor, even on a
            // slope where part of it is in the hillside (r177: a roof over walls filled the room below solid).
            const onBuilt = [...lowest.values()].some(c => {
                const b = at(active, c.x, c.y - 1, c.z);
                return b && ctx.built?.has?.(b.position);
            });
            const onGround =
                a.shape === 'walls' ||
                (!onBuilt && groundFilled.length > 0) ||
                (!onBuilt &&
                    [...lowest.values()].some(c => {
                        const b = at(active, c.x, c.y - 1, c.z);
                        return b && NATURAL_TERRAIN.test(b.name) && !/leaves/.test(b.name) && solidSupport(b);
                    }));
            // Walls on a slope go down to the ground however far it falls away (up to 6): a gap under a wall is
            // a way in (r174: walls on a hillside left 10 bottom blocks over air). A ring floating over ground
            // all round is a guessed y1 instead; that, and other shapes, fill 2 at most.
            const groundUnder = c => {
                for (let y = y0 - 1; y >= y0 - 7; y--) {
                    const b = at(active, c.x, y, c.z);
                    if (!b) return null;
                    if (solidSupport(b) && !/leaves/.test(b.name)) return y;
                }
                return null;
            };
            const bottom = onGround ? [...lowest.values()].filter(c => c.y === y0) : [];
            const grounds = bottom.map(groundUnder);
            const nearest = Math.max(...grounds.filter(g => g != null), -Infinity);
            const slope = a.shape === 'walls' && nearest >= y0 - 3;
            bottom.forEach((c, i) => {
                const g = grounds[i];
                if (g == null || g >= y0 - 1 || (!slope && g < y0 - 3)) return;
                for (let y = g + 1; y < y0; y++)
                    if (replaceable.includes(at(active, c.x, y, c.z)?.name)) foundation.push({ x: c.x, y, z: c.z });
            });
            cells.unshift(...foundation);
            const yLow = Math.min(y0, ...foundation.map(f => f.y));
            const end = Number.isFinite(deadline) ? deadline : Date.now() + PLACE_LINE_MS;
            const softEnd = end - Math.min(PLACE_MS / 2, (end - Date.now()) / 3);
            const done = new Set(),
                present = new Set(),
                failures = new Map(),
                towers = [];
            let stopped = null;
            // Several passes: a cell with no support yet may get one from a neighbour placed later in the pass.
            for (let pass = 0; pass < 4 && !stopped; pass++) {
                let progress = false;
                for (let y = yLow; y <= y1 && !stopped; y++) {
                    const layer = cells.filter(c => c.y === y && !done.has(cellKey(c)) && !present.has(cellKey(c)));
                    while (layer.length && !stopped) {
                        if (signal?.aborted) throw signal.reason ?? abortError('Tool cancelled');
                        if (Date.now() > softEnd) {
                            stopped = 'time';
                            break;
                        }
                        // Grow from cells that already touch something solid (like a player extending a wall),
                        // nearest first; a cell with nothing beside it yet waits until a neighbour is built.
                        const me = active.entity.position;
                        const touches = c =>
                            [
                                [1, 0, 0],
                                [-1, 0, 0],
                                [0, 1, 0],
                                [0, -1, 0],
                                [0, 0, 1],
                                [0, 0, -1],
                            ].some(([dx, dy, dz]) => solidSupport(at(active, c.x + dx, c.y + dy, c.z + dz)));
                        const dist = c => Math.hypot(c.x + 0.5 - me.x, c.z + 0.5 - me.z);
                        layer.sort((p, q) => Number(touches(q)) - Number(touches(p)) || dist(p) - dist(q));
                        const cell = layer.shift(),
                            k = cellKey(cell);
                        // One slow cell must not run into the action deadline and lose the whole report.
                        const cellStop = new AbortController();
                        const forward = () => cellStop.abort(signal.reason);
                        signal?.addEventListener('abort', forward, { once: true });
                        // Each cell also gets its own budget, so one hard-to-reach cell cannot eat the whole call.
                        const overall = end - 4000 - Date.now();
                        const cellOnly = overall > CELL_MS;
                        const timer = setTimeout(
                            () => cellStop.abort(abortError(cellOnly ? 'cell took too long' : 'place_box time limit')),
                            Math.max(0, cellOnly ? CELL_MS : overall),
                        );
                        try {
                            const r = await placeBlock(active, { block: a.block, ...cell }, cellStop.signal, {
                                keepScaffold: towers,
                            });
                            (r.alreadyPresent ? present : done).add(k);
                            failures.delete(k);
                            progress = true;
                        } catch (error) {
                            if (signal?.aborted) throw error;
                            if (cellStop.signal.aborted && !cellOnly) {
                                stopped = 'time';
                                break;
                            }
                            if (cellStop.signal.aborted) {
                                failures.set(k, {
                                    at: cell,
                                    code: 'timeout',
                                    reason: `could not reach a spot to place it within ${CELL_MS / 1000}s; skipped`,
                                });
                                continue;
                            }
                            if (error?.name === 'AbortError') throw error;
                            const code = failureCode(error);
                            failures.set(k, {
                                at: cell,
                                code,
                                reason: (failureFacts.get(error) ?? {}).reason ?? String(error?.message ?? error),
                            });
                            if (code === 'missing_item') stopped = 'out_of_blocks';
                        } finally {
                            clearTimeout(timer);
                            signal?.removeEventListener('abort', forward);
                            // A cell cut off mid-walk leaves its goal running; clear it so the next cell's
                            // walk does not fail with "goal was changed".
                            if (cellStop.signal.aborted) {
                                active.pathfinder?.setGoal?.(null);
                                active.clearControlStates?.();
                            }
                        }
                    }
                }
                if (!progress || !failures.size) break;
            }
            // Take down towers kept between cells; a tower block that sits in one of the box's own cells
            // and is the box's block stays as part of the build.
            let towerCleanup = null;
            if (towers.length && !signal?.aborted) {
                const wanted = new Set(cells.map(cellKey));
                const keep = towers.filter(t => wanted.has(cellKey(t)) && t.name === a.block);
                for (const t of keep) done.add(cellKey(t));
                const rest = towers.filter(t => !keep.includes(t));
                towerCleanup = rest.length ? await removeScaffold(active, rest, { x: NaN, y: NaN, z: NaN }) : null;
            }
            const left = cells.length - done.size - present.size;
            // Floating bottom cells usually mean y1 was guessed: say where the ground under the box really is.
            // Bottom blocks can also go in held up by their neighbours alone, leaving the box hanging over a dip.
            const lowestBuilt = new Map();
            for (const c of cells) {
                const k = `${c.x},${c.z}`;
                if (at(active, c.x, c.y, c.z)?.name !== a.block) continue;
                if (!lowestBuilt.has(k) || lowestBuilt.get(k).y > c.y) lowestBuilt.set(k, c);
            }
            const overAir = [...lowestBuilt.values()].filter(c => {
                const b = at(active, c.x, c.y - 1, c.z);
                return b && !solidSupport(b) && b.name !== a.block;
            });
            const floating =
                overAir.length > 0 || [...failures.values()].some(f => f.code === 'no_support' && f.at.y === y0);
            let ground = null;
            if (floating) {
                const heights = [];
                for (const [x, z] of [
                    [x0, z0],
                    [x1, z0],
                    [x0, z1],
                    [x1, z1],
                    [Math.round((x0 + x1) / 2), Math.round((z0 + z1) / 2)],
                ])
                    for (let y = y0 - 1; y >= y0 - 24; y--) {
                        const b = at(active, x, y, z);
                        if (!b) break;
                        if (solidSupport(b) && !/leaves/.test(b.name)) {
                            heights.push(y);
                            break;
                        }
                    }
                // A roof or upper floor over something built: the trouble is the unfinished layer under it,
                // not the ground (r174: a roof over walls that stopped short was told to move to y=70).
                const ring = [];
                let builtBelow = 0;
                for (let x = x0; x <= x1; x++)
                    for (let z = z0; z <= z1; z++) {
                        const b = at(active, x, y0 - 1, z);
                        if (b && ctx.built?.has?.(b.position)) builtBelow++;
                        else if ((x === x0 || x === x1 || z === z0 || z === z1) && b && !solidSupport(b))
                            ring.push({ x, y: y0 - 1, z });
                    }
                if (builtBelow && ring.length) {
                    ground = {
                        unfinishedBelow: ring.length,
                        unfinishedBelowAt: ring.slice(0, 4),
                        hint: `The layer under this box is not finished: ${ring.length} cell(s) around its edge at y=${y0 - 1} are empty (e.g. ${ring
                            .slice(0, 3)
                            .map(cellKey)
                            .join(
                                '; ',
                            )}), so parts of y1=${y0} have nothing to rest on. Finish the walls below first (call place_box for them again), then this.`,
                    };
                } else if (heights.length) {
                    const lo = Math.min(...heights),
                        hi = Math.max(...heights);
                    ground = {
                        groundY: lo === hi ? lo : { min: lo, max: hi },
                        hint:
                            hi + 1 === y0
                                ? `The bottom layer y1=${y0} floats over low ground: the ground under this box is uneven (y=${lo}..${hi}), so the low part has nothing to rest on. Fill it up to y=${hi} first (place or place_box from y=${lo + 1}), or pick flatter ground.`
                                : `The bottom layer y1=${y0} floats: the ground under this box is at y=${lo === hi ? lo : `${lo}..${hi}`}. Use y1=${hi + 1} to build on the ground${lo !== hi ? ' (fill the low side first, or pick flatter ground)' : ''}.`,
                    };
                }
            }
            // Walls whose bottom layer is sunk in the ground: the ground inside is the floor, so the room is lower
            // than the walls are high (r195: walls y=67..68 around ground at y=67 left one block of room).
            let sunk = null;
            if (a.shape === 'walls' && x1 - x0 >= 2 && z1 - z0 >= 2) {
                let inside = 0,
                    ground0 = 0;
                for (let x = x0 + 1; x < x1; x++)
                    for (let z = z0 + 1; z < z1; z++) {
                        inside++;
                        const b = at(active, x, y0, z);
                        if (b && NATURAL_TERRAIN.test(b.name) && !/leaves/.test(b.name) && solidSupport(b)) ground0++;
                    }
                if (ground0 * 2 > inside)
                    sunk = {
                        insideGroundAt: y0,
                        insideGroundCells: ground0,
                        headroom: y1 - y0,
                        sunkHint: `Inside these walls the ground is at y=${y0} (${ground0} of ${inside} cells), the same height as the bottom layer, so the room inside is ${y1 - y0} block(s) high (y=${y0 + 1}..${y1}), not ${y1 - y0 + 1}.`,
                    };
            }
            const summary = {
                ...(ground ?? {}),
                ...(sunk ?? {}),
                box: { from: { x: x0, y: y0, z: z0 }, to: { x: x1, y: y1, z: z1 }, shape: a.shape },
                cells: cells.length,
                ...(foundation.length ? { foundation: foundation.length } : {}),
                ...(overAir.length
                    ? {
                          bottomOverAir: overAir.length,
                          bottomOverAirAt: overAir.slice(0, 4).map(c => ({ x: c.x, y: c.y, z: c.z })),
                      }
                    : {}),
                ...(groundFilled.length ? { groundFilled: groundFilled.length } : {}),
                ...(towerCleanup
                    ? {
                          scaffoldRemoved: towerCleanup.removed,
                          ...(towerCleanup.left.length ? { scaffoldLeft: towerCleanup.left } : {}),
                      }
                    : {}),
                ...(obstructed.length
                    ? { obstructedCount: obstructed.length, obstructed: obstructed.slice(0, 6) }
                    : {}),
                placedCount: done.size,
                alreadyThere: present.size,
                remaining: left,
                ...(failures.size
                    ? {
                          failedCount: failures.size,
                          failures: [...failures.values()].slice(0, 6),
                      }
                    : {}),
                ...(stopped === 'out_of_blocks'
                    ? {
                          stopped: `out of ${a.block}`,
                          need: left,
                          next: `get ${left} more ${a.block}, then place_box again`,
                      }
                    : stopped === 'time' && done.size
                      ? { stopped: 'time limit', next: 'call place_box again with the same box to continue' }
                      : {}),
            };
            const unreachable = [...failures.values()].filter(
                f => f.code === 'timeout' || /reach/.test(f.reason ?? ''),
            );
            if (left && !done.size) {
                // Other full blocks you carry, in case the requested one ran out.
                const others = active.inventory
                    .items()
                    .filter(
                        i =>
                            i.name !== a.block &&
                            active.registry?.blocksByName?.[i.name]?.boundingBox === 'block' &&
                            i.count >= 4,
                    )
                    .reduce((m, i) => m.set(i.name, (m.get(i.name) ?? 0) + i.count), new Map());
                const alt = others.size
                    ? ` You carry ${[...others].map(([n, c]) => `${c} ${n}`).join(', ')}, which could be used instead.`
                    : '';
                throw failWith(
                    stopped === 'out_of_blocks' ? 'missing_item' : unreachable.length ? 'no_path' : 'action_failed',
                    stopped === 'out_of_blocks'
                        ? `You have no ${a.block}. Get ${left} first.${alt}`
                        : (ground?.hint ??
                              (unreachable.length >= failures.size / 2 && failures.size
                                  ? `Placed nothing this time: ${unreachable.length} cell(s) could not be reached from any spot you could stand on (first at ${cellKey(unreachable[0].at)}: ${String(unreachable[0].reason ?? '').slice(0, 220)}). Trying the same box again will likely fail the same way; go_to right next to the remaining cells first, clear what is in the way, or build somewhere more open.`
                                  : `Placed nothing this time; first failure at ${cellKey([...failures.values()][0]?.at ?? cells[0])}: ${[...failures.values()][0]?.reason ?? 'unknown'}`) +
                                  (present.size ? ` (${present.size} cells were already done.)` : '')),
                    summary,
                );
            }
            return summary;
        },
        { ...body, required: ['block', 'x1', 'y1', 'z1', 'x2', 'y2', 'z2', 'shape'] },
    );
    return { placeBlock };
}
