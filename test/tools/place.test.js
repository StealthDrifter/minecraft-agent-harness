import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import * as perception from '../../src/skills/perception.js';
import * as survival from '../../src/skills/survival.js';
import { createGameTools, createActionRunner, failureCode } from '../../src/tools/game-tools.js';
import minecraftData from 'minecraft-data';
const registry = minecraftData('1.21.4');

const key = p => `${p.x},${p.y},${p.z}`;
function makeWorld(
    solids,
    {
        mode = 'creative',
        at = [0.5, -60, 0.5],
        path = () => 'success',
        item = true,
        built = null,
        world = undefined,
    } = {},
) {
    const cells = new Map(solids.map(([x, y, z, name = 'stone']) => [key({ x, y, z }), name]));
    const block = p => {
        const n = cells.get(key(p)) ?? 'air';
        // Ground cover has no collision box, as in the game.
        const open = n === 'air' || /^(leaf_litter|short_grass)$/.test(n);
        return {
            name: n,
            position: new Vec3(p.x, p.y, p.z),
            shapes: open ? [] : [[0, 0, 0, 1, 1, 1]],
            boundingBox: open ? 'empty' : 'block',
        };
    };
    const placed = [],
        log = [],
        dug = [];
    const b = {
        username: 'T',
        game: { gameMode: mode },
        pi_game_mode: mode,
        version: '1.21.4',
        registry,
        entity: { id: 1, position: new Vec3(...at), eyeHeight: 1.62, yaw: 0, pitch: 0, onGround: true },
        entities: {},
        inventory: {
            items: () => [],
            slots: new Array(46).fill(null),
            findInventoryItem: n => (item || n === 'dirt' ? { name: n, type: 1, count: 64 } : null),
        },
        world: { getBlock: p => block(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))) },
        creative: {
            setInventorySlot: async () => {
                log.push('GIVE_SCAFFOLD');
            },
        },
        pathfinder: {
            setMovements(m) {
                b._moves = m;
            },
            setGoal() {},
            stop() {},
            getPathTo(m, goal) {
                const s = path(m, goal);
                log.push(`PATH ${m.allow1by1towers ? 'scaf' : 'plain'} ${goal.x},${goal.y},${goal.z} ${s}`);
                return { status: s, path: [] };
            },
            goto: async goal => {
                log.push(
                    `GOTO ${goal.x},${goal.y},${goal.z} towers=${b._moves?.allow1by1towers} floor=${cells.has(key({ x: goal.x, y: goal.y - 1, z: goal.z }))}`,
                );
                b.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
            },
        },
        clearControlStates() {},
        stopDigging() {},
        deactivateItem() {},
        setControlState(k, v) {
            if (k === 'jump' && v) {
                b._jump = true;
                b.entity.onGround = false;
                b.entity.position = b.entity.position.offset(0, 1.1, 0);
            }
        },
        dig: async blk => {
            dug.push(key(blk.position));
            cells.delete(key(blk.position));
            const q = b.entity.position;
            let y = Math.floor(q.y);
            while (!cells.has(key({ x: Math.floor(q.x), y: y - 1, z: Math.floor(q.z) })) && y > -61) y--;
            b.entity.position = new Vec3(q.x, y, q.z);
        },
        equip: async it => {
            b._held = it?.name;
        },
        lookAt: async () => {},
        heldItem: { type: 1 },
        chat() {},
        placeBlock: async (ref, face) => {
            const t = ref.position.plus(face);
            cells.set(key(t), b._jump ? (b._held ?? 'dirt') : /_door$/.test(b._held ?? '') ? b._held : 'oak_planks');
            placed.push(key(t));
            if (b._jump) {
                b._jump = false;
                b.entity.position = new Vec3(b.entity.position.x, t.y + 1, b.entity.position.z);
                b.entity.onGround = true;
            }
        },
    };
    b.blockAt = p => block(p);
    const tools = createGameTools({
        bot: b,
        perception,
        skills: survival,
        observe: async () => ({ state: {}, frame: null }),
        built,
        world,
        optionalTools: ['place_box', 'shelter'],
    });
    return { b, cells, placed, log, dug, run: (n, a) => tools.find(t => t.name === n).execute('id', a), tools };
}
const floor = [];
for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) floor.push([x, -61, z, 'grass_block']);

test('tool surface: place replaces place_block/approach_to_place; go_to/break_block/place_line kept', () => {
    const names = makeWorld(floor).tools.map(t => t.name);
    for (const n of ['place', 'place_line', 'go_to', 'break_block']) assert.ok(names.includes(n), n);
    for (const n of ['place_block', 'approach_to_place']) assert.ok(!names.includes(n), n);
});
test('in reach: places without moving, reports movement none', async () => {
    const w = makeWorld(floor, { at: [0.5, -60, 0.5] });
    const r = await w.run('place', { x: 3, y: -60, z: 0, block: 'oak_planks' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.equal(r.details.result.movement.mode, 'none');
    assert.deepEqual(w.placed, ['3,-60,0']);
    assert.ok(!w.log.some(l => l.startsWith('GOTO')));
});
test('off-by-one fixed: never stands where the placer would step away (feet/head < 1.1 of the target corner)', async () => {
    const w = makeWorld(floor, { at: [-7.5, -60, -7.5] });
    const r = await w.run('place', { x: 6, y: -60, z: 6, block: 'oak_planks' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    const s = r.details.result.movement.stand;
    const feet = { x: s.x + 0.5, y: s.y, z: s.z + 0.5 };
    assert.ok(Math.hypot(feet.x - 6, feet.y + 60, feet.z - 6) >= 1.1);
    assert.ok(Math.hypot(feet.x - 6, feet.y + 1 + 60, feet.z - 6) >= 1.1);
    assert.equal(r.details.result.movement.mode, 'walk');
    assert.deepEqual(w.placed, ['6,-60,6']);
});
test('placing into the cell you stand in steps to a free neighbour first', async () => {
    const w = makeWorld(floor, { at: [2.5, -60, 2.5] });
    const r = await w.run('place', { x: 2, y: -60, z: 2, block: 'oak_planks' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 500));
    assert.deepEqual(w.placed, ['2,-60,2']);
    const p = w.b.entity.position;
    assert.ok(Math.floor(p.x) !== 2 || Math.floor(p.z) !== 2, 'moved off the cell');
});
test('standing at the target corner moves away first instead of letting the placer walk silently', async () => {
    const w = makeWorld(floor, { at: [5.5, -60, 5.5] });
    const r = await w.run('place', { x: 5, y: -60, z: 6, block: 'oak_planks' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.notEqual(r.details.result.movement.mode, 'none');
});
test('no_support: structured failure with missingSupport chain and a concrete next call; repeat flag on second try', async () => {
    const w = makeWorld(floor, { at: [0.5, -60, 0.5] });
    const r = await w.run('place', { x: 2, y: -57, z: 0, block: 'oak_planks' });
    assert.equal(r.isError, true);
    assert.equal(failureCode(r), 'no_support');
    const f = r.details;
    assert.equal(f.code, 'no_support');
    assert.equal(f.facts.repeat, false);
    assert.deepEqual(f.facts.missingSupport.placeFirst, { x: 2, y: -60, z: 0 });
    assert.deepEqual(f.facts.missingSupport.touchesTarget, { x: 2, y: -58, z: 0 });
    assert.equal(f.facts.missingSupport.blocksNeeded, 3);
    assert.equal(f.facts.next, 'place_line(2,-60,0,oak_planks,axis=y,count=3)');
    assert.match(f.facts.reason, /ground \(y=-61\)/);
    assert.match(f.facts.reason, /or 3 support blocks in a row, starting with place\(2,-60,0,oak_planks\)/);
    const r2 = await w.run('place', { x: 2, y: -57, z: 0, block: 'oak_planks' });
    assert.equal(r2.details.facts.repeat, true);
    // The second identical failure is counted as a repeat of the first, not as a new message.
    assert.match(r2.details.error, /made this exact call 2 times/);
    assert.doesNotMatch(r2.details.error, /This cell already failed before/);
    const r3 = await w.run('place', { x: 2, y: -57, z: 0, block: 'oak_planks' });
    assert.match(r3.details.error, /made this exact call 3 times/);
    assert.deepEqual(w.placed, []);
});
test('occupied: same block is success (already present); other block fails occupied_target with next', async () => {
    const w = makeWorld([...floor, [1, -60, 0, 'oak_planks'], [2, -60, 0, 'cobblestone']]);
    const ok = await w.run('place', { x: 1, y: -60, z: 0, block: 'oak_planks' });
    assert.equal(ok.details.result.alreadyPresent, true);
    const bad = await w.run('place', { x: 2, y: -60, z: 0, block: 'oak_planks' });
    assert.equal(failureCode(bad), 'occupied_target');
    assert.match(bad.details.facts.next, /another cell/);
    assert.deepEqual(w.dug, []);
});
test('a door into a wall names both cells in the way, so one round of breaking is enough', async () => {
    const w = makeWorld([...floor, [2, -60, 0, 'oak_planks'], [2, -59, 0, 'oak_planks']]);
    const r = await w.run('place', { x: 2, y: -60, z: 0, block: 'oak_door' });
    assert.equal(failureCode(r), 'occupied_target');
    assert.match(r.details.error, /two blocks tall and 2,-59,0 above holds oak_planks/);
    assert.match(r.details.facts.next, /break_block\(2,-60,0\) and break_block\(2,-59,0\)/);
});
test('a door into a wall agents built cuts the doorway through it, then places the door', async () => {
    const wall = [];
    for (let x = 0; x <= 4; x++) for (let y = -60; y <= -58; y++) wall.push([x, y, 0, 'oak_planks']);
    const ours = new Set(wall.map(([x, y, z]) => `${x},${y},${z}`));
    const built = { has: p => ours.has(`${p.x},${p.y},${p.z}`), builder: () => 'Ada' };
    const w = makeWorld([...floor, ...wall], { at: [2.5, -60, -2.5], built });
    const r = await w.run('place', { x: 2, y: -60, z: 0, block: 'oak_door' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.deepEqual(
        r.details.result.doorwayCut.map(c => `${c.x},${c.y},${c.z}`),
        ['2,-60,0', '2,-59,0'],
    );
    assert.deepEqual(w.dug.sort(), ['2,-59,0', '2,-60,0']);
    assert.equal(w.cells.get('2,-58,0'), 'oak_planks', 'the wall above the doorway stays');
    assert.equal(w.cells.get('2,-60,0'), 'oak_door');
});
test('a door into a built wall over a dip cuts nothing when there is no floor under the door', async () => {
    const wall = [];
    for (let x = 0; x <= 4; x++) for (let y = -59; y <= -57; y++) wall.push([x, y, 0, 'oak_planks']);
    const ours = new Set(wall.map(([x, y, z]) => `${x},${y},${z}`));
    const built = { has: p => ours.has(`${p.x},${p.y},${p.z}`), builder: () => 'Ada' };
    const dip = floor.filter(([x, , z]) => !(x === 2 && z === 0));
    const w = makeWorld([...dip, ...wall], { at: [2.5, -60, -2.5], built });
    const r = await w.run('place', { x: 2, y: -59, z: 0, block: 'oak_door' });
    assert.equal(failureCode(r), 'no_support');
    assert.match(r.details.error, /no doorway was cut/);
    assert.deepEqual(w.dug, []);
});
test('a door over a one-block dip of leaf litter fills the dip, then goes in', async () => {
    const wall = [];
    for (let x = 0; x <= 4; x++) for (let y = -59; y <= -57; y++) if (x !== 2) wall.push([x, y, 0, 'oak_planks']);
    wall.push([2, -57, 0, 'oak_planks']);
    const w = makeWorld([...floor, [2, -60, 0, 'leaf_litter'], ...wall], { at: [2.5, -60, -2.5] });
    w.b.inventory.items = () => [
        { name: 'oak_planks', type: 1, count: 20, slot: 36 },
        { name: 'oak_door', type: 2, count: 1, slot: 37 },
    ];
    const r = await w.run('place', { x: 2, y: -59, z: 0, block: 'oak_door' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.deepEqual(r.details.result.floorFilled, { x: 2, y: -60, z: 0, block: 'oak_planks' });
    assert.equal(w.cells.get('2,-59,0'), 'oak_door');
});
test('a door on leaves is refused before the click, since the server will not take it', async () => {
    const w = makeWorld([...floor, [2, -60, 0, 'oak_leaves'], [1, -59, 0, 'oak_planks']]);
    const r = await w.run('place', { x: 2, y: -59, z: 0, block: 'oak_door' });
    assert.equal(failureCode(r), 'no_support');
    assert.match(r.details.error, /holds oak_leaves/);
    assert.equal(w.placed.length, 0);
});
test('natural terrain in the target cell is mined out first, then placed', async () => {
    const w = makeWorld([...floor, [1, -60, 0, 'dirt']]);
    const r = await w.run('place', { x: 1, y: -60, z: 0, block: 'oak_planks' });
    assert.equal(r.details.result?.cleared, 'dirt', JSON.stringify(r.details).slice(0, 400));
    assert.ok(w.dug.length >= 1);
});
test('place_line skips a failed cell and keeps going', async () => {
    const w = makeWorld([...floor, [2, -60, 0, 'cobblestone']]);
    const r = await w.run('place_line', { block: 'oak_planks', x: 1, y: -60, z: 0, axis: 'x', count: 3 });
    const res = r.details.result;
    assert.equal(res?.placedCount, 2, JSON.stringify(r.details).slice(0, 400));
    assert.equal(res.failedCount, 1);
    assert.equal(res.failures[0].code, 'occupied_target');
});
test('scaffold in survival with no dirt towers with the planks you carry and removes them again', async () => {
    const pillar = [];
    for (let y = -60; y <= -55; y++) pillar.push([0, y, 3]);
    const w = makeWorld([...floor, ...pillar], {
        mode: 'survival',
        at: [0.5, -60, -6.5],
        path: (m, g) => (g.y === -60 ? 'success' : 'noPath'),
    });
    w.b.inventory.items = () => [{ name: 'oak_planks', type: 1, count: 20, slot: 36 }];
    const r = await w.run('place', { x: 0, y: -54, z: 3, block: 'oak_planks' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    const mv = r.details.result.movement;
    assert.equal(mv.mode, 'scaffold');
    assert.ok(mv.scaffoldPlaced >= 1);
    assert.equal(mv.scaffoldRemoved, mv.scaffoldPlaced);
    assert.equal(w.cells.get('0,-54,3'), 'oak_planks');
});
test('place_box keeps a scaffold tower up between cells and takes it down at the end', async () => {
    const pillar = [];
    for (let y = -60; y <= -55; y++) pillar.push([0, y, 3]);
    const w = makeWorld([...floor, ...pillar], {
        at: [0.5, -60, -6.5],
        path: (m, g) => (g.y === -60 ? 'success' : 'noPath'),
    });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -54,
        z1: 2,
        x2: 0,
        y2: -54,
        z2: 3,
        shape: 'solid',
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    const res = r.details.result;
    assert.equal(res.placedCount, 2, JSON.stringify(res).slice(0, 400));
    assert.ok(res.scaffoldRemoved >= 1, JSON.stringify(res).slice(0, 400));
    assert.ok(![...w.cells.values()].includes('dirt'), 'tower removed');
    assert.equal(w.log.filter(l => l.startsWith('GOTO')).length, 1, w.log.join('\n'));
});
test('leaves hidden behind other leaves are cleared through the canopy, as a player would', async () => {
    // Target 0,-58,2 (leaves) sits behind a wall of leaves at z=1 seen from the agent at z=-1.
    const canopy = [[0, -58, 2, 'oak_leaves']];
    for (let x = -1; x <= 1; x++) for (let y = -59; y <= -57; y++) canopy.push([x, y, 1, 'oak_leaves']);
    const w = makeWorld([...floor, [0, -59, 2], [0, -59, 3], ...canopy], {
        at: [0.5, -60, -0.5],
    });
    const r = await w.run('place', { x: 0, y: -58, z: 2, block: 'oak_planks' });
    assert.ok(!w.log.some(l => l.startsWith('GOTO') && w.dug.length === 0), 'cleared from where it stood');
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.equal(w.cells.get('0,-58,2'), 'oak_planks');
    assert.ok(w.dug.length >= 2, JSON.stringify(w.dug));
    assert.ok(w.dug.includes('0,-58,2') && w.dug.some(d => d.endsWith(',1')), JSON.stringify(w.dug));
});
test('leaves between you and the support face are broken and the placement retried', async () => {
    // Target 0,-60,1 rests on the floor; a wall of leaves at z=-1 stands between it and the agent.
    const leaves = [];
    for (let x = -1; x <= 1; x++) for (let y = -60; y <= -58; y++) leaves.push([x, y, -1, 'oak_leaves']);
    const w = makeWorld([...floor, ...leaves], { at: [0.5, -60, -2.5], path: () => 'noPath' });
    const r = await w.run('place', { x: 0, y: -60, z: 1, block: 'oak_planks' });
    assert.equal(r.isError, undefined, JSON.stringify({ dug: w.dug, log: w.log.slice(0, 6) }));
    assert.equal(w.cells.get('0,-60,1'), 'oak_planks');
    assert.ok(
        w.dug.some(d => d.endsWith(',-1')),
        JSON.stringify(w.dug),
    );
});
test('a door under a filled cell fails at once and names the block above', async () => {
    const w = makeWorld([...floor, [2, -59, 0, 'oak_planks']], { at: [0.5, -60, -2.5] });
    const r = await w.run('place', { x: 2, y: -60, z: 0, block: 'oak_door' });
    assert.equal(failureCode(r), 'occupied_target');
    assert.match(r.content[0].text, /two blocks tall.*2,-59,0.*oak_planks/);
    assert.deepEqual(w.placed, []);
});
test('a door with air under it fails at once and names the cell below', async () => {
    // A wall block beside the target offers a face to click, but nothing solid is under the door.
    const w = makeWorld([...floor, [3, -60, 0, 'oak_planks'], [3, -59, 0, 'oak_planks']], { at: [0.5, -60, -2.5] });
    const r = await w.run('place', { x: 2, y: -59, z: 0, block: 'oak_door' });
    assert.equal(failureCode(r), 'no_support');
    assert.match(r.content[0].text, /stand on a solid block.*2,-60,0 below it holds air/);
    // The suggestion fills the floor with a full block and keeps the door where it was asked for,
    // never a door under the door.
    assert.equal(r.details.facts.next, 'place(2,-60,0,dirt), then place the oak_door at 2,-59,0 again');
    assert.deepEqual(w.placed, []);
});
test('a floating torch is offered a column of a solid block under it, not a column of torches', async () => {
    const w = makeWorld(floor, { at: [0.5, -60, -2.5] });
    const r = await w.run('place', { x: 3, y: -56, z: 0, block: 'torch' });
    assert.equal(failureCode(r), 'no_support');
    assert.match(r.content[0].text, /place_line\(3,-60,0,/);
    assert.doesNotMatch(r.content[0].text, /torch,axis=y/);
});
test('scaffold uses the planks you have plenty of rather than a few dirt', async () => {
    const pillar = [];
    for (let y = -60; y <= -55; y++) pillar.push([0, y, 3]);
    const w = makeWorld([...floor, ...pillar], {
        mode: 'survival',
        at: [0.5, -60, -6.5],
        path: (m, g) => (g.y === -60 ? 'success' : 'noPath'),
    });
    w.b.inventory.items = () => [
        { name: 'dirt', type: 2, count: 3, slot: 36 },
        { name: 'oak_planks', type: 1, count: 40, slot: 37 },
    ];
    const r = await w.run('place', { x: 0, y: -54, z: 3, block: 'oak_planks' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.equal(r.details.result.movement.mode, 'scaffold');
    assert.ok(r.details.result.movement.scaffoldPlaced >= 4, JSON.stringify(r.details.result.movement));
});
test('air is rejected (place never removes)', async () => {
    const w = makeWorld(floor);
    const r = await w.run('place', { x: 1, y: -60, z: 0, block: 'air' });
    assert.equal(failureCode(r), 'validation');
});
test('scaffold: no walkable stand, walks to a tower base, towers with dirt one jump per level, target placed, scaffold removed, movement reported', async () => {
    const pillar = [];
    for (let y = -60; y <= -55; y++) pillar.push([0, y, 3]);
    const w = makeWorld([...floor, ...pillar], {
        at: [0.5, -60, -6.5],
        path: (m, g) => (g.y === -60 ? 'success' : 'noPath'),
    });
    const r = await w.run('place', { x: 0, y: -54, z: 3, block: 'oak_planks' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    const mv = r.details.result.movement;
    assert.equal(mv.mode, 'scaffold');
    assert.ok(mv.scaffoldPlaced >= 1, JSON.stringify(mv));
    assert.equal(mv.scaffoldRemoved, mv.scaffoldPlaced);
    assert.deepEqual(mv.scaffoldLeft, []);
    assert.equal(w.cells.get('0,-54,3'), 'oak_planks');
    assert.ok(![...w.cells.values()].includes('dirt'));
    assert.ok(w.placed.includes('0,-54,3'));
    for (const d of w.dug) assert.notEqual(d, '0,-54,3');
    assert.equal(w.log.filter(l => l.startsWith('GOTO')).length, 1);
});
test('no_path when neither walking nor scaffolding can reach: suggests go_to, single attempt', async () => {
    const w = makeWorld(floor, { at: [-7.5, -60, -7.5], path: () => 'noPath' });
    const r = await w.run('place', { x: 6, y: -60, z: 6, block: 'oak_planks' });
    assert.equal(failureCode(r), 'no_path');
    assert.match(r.details.facts.next, /^go_to\(/);
    assert.equal(w.log.filter(l => l.startsWith('GOTO')).length, 0);
});
test('above eye height uses the stricter reach margin (reach - 0.8)', async () => {
    const w = makeWorld([...floor, [7, -59, 6], [7, -58, 6]], { at: [-7.5, -60, -7.5] });
    const r = await w.run('place', { x: 6, y: -58, z: 6, block: 'oak_planks' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    const mv = r.details.result.movement;
    assert.equal(mv.mode, 'walk');
    assert.ok(-58 >= mv.stand.y + 1.62 - 0.5);
    assert.ok(mv.faceDistance <= 5 - 0.8, JSON.stringify(mv));
});
test('place_line is a batch of place calls: skips present cells, stops at first failure with structured fields', async () => {
    const w = makeWorld([...floor, [1, -60, 0, 'oak_planks']], { at: [0.5, -60, -2.5] });
    const r = await w.run('place_line', { block: 'oak_planks', x: 0, y: -60, z: 0, axis: 'x', count: 3 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.deepEqual(r.details.result.placed, [
        { x: 0, y: -60, z: 0 },
        { x: 2, y: -60, z: 0 },
    ]);
    assert.deepEqual(r.details.result.alreadyThere, [{ x: 1, y: -60, z: 0 }]);
    assert.equal(r.details.result.note, undefined);
    const again = await w.run('place_line', { block: 'oak_planks', x: 0, y: -60, z: 0, axis: 'x', count: 3 });
    assert.equal(again.details.result.placedCount, 0);
    assert.equal(again.details.result.alreadyThere.length, 3);
    assert.match(again.details.result.note, /All 3 cells already hold oak_planks; this line is already built/);
    const f = await w.run('place_line', { block: 'oak_planks', x: 3, y: -56, z: 0, axis: 'x', count: 2 });
    assert.equal(failureCode(f), 'no_support');
    assert.ok(f.details.facts.firstFailure.next);
    assert.equal(typeof f.details.facts.firstFailure.repeat, 'boolean');
    assert.ok(f.details.facts.firstFailure.missingSupport);
});
test('placement never digs, even if the target fills between preflight and click', async () => {
    const w = makeWorld(floor, { at: [0.5, -60, 0.5] });
    const realEquip = w.b.equip;
    w.b.equip = async (...a) => {
        w.cells.set('3,-60,0', 'stone');
        return realEquip(...a);
    };
    const r = await w.run('place', { x: 3, y: -60, z: 0, block: 'oak_planks' });
    assert.equal(r.isError, true);
    assert.deepEqual(w.dug, []);
    assert.ok(r.details.facts.next);
});

test('place_line stops starting new cells before its deadline margin (never cut off mid-cell)', async () => {
    const w = makeWorld(floor, { at: [0.5, -60, 0.5] });
    const realNow = Date.now;
    let shift = 0;
    const realPlace = w.b.placeBlock;
    w.b.placeBlock = async (ref, face) => {
        await realPlace(ref, face);
        shift = 95000;
    };
    Date.now = () => realNow() + shift;
    try {
        const r = await w.run('place_line', { block: 'oak_planks', x: 2, y: -60, z: 0, axis: 'z', count: 3 });
        const s = r.details.result;
        assert.equal(s.placedCount, 1);
        assert.equal(s.stoppedEarly, 'deadline_margin');
        assert.equal(s.notAttempted, 2);
    } finally {
        Date.now = realNow;
    }
});

test('scaffold left by an aborted place is never dug by a later action (may be a peer block by then)', async () => {
    const pillar = [];
    for (let y = -60; y <= -55; y++) pillar.push([0, y, 3]);
    const w = makeWorld([...floor, ...pillar], {
        at: [0.5, -60, -6.5],
        path: (m, g) => (g.y === -60 ? 'success' : 'noPath'),
    });
    const ctl = new AbortController(),
        realPlace = w.b.placeBlock;
    w.b.placeBlock = async (ref, face) => {
        if (w.b._jump) return realPlace(ref, face);
        ctl.abort(new Error('deadline'));
        throw new Error('interrupted');
    };
    const tools = createGameTools({
        bot: w.b,
        perception,
        skills: survival,
        observe: async () => ({ state: {}, frame: null }),
        actionRunner: createActionRunner(w.b, { settleTimeoutMs: 15000 }),
    });
    const run = (n, a, sig) => tools.find(t => t.name === n).execute('id', a, sig);
    const r = await run('place', { x: 0, y: -54, z: 3, block: 'oak_planks' }, ctl.signal);
    assert.equal(r.isError, true);
    w.b.placeBlock = realPlace;
    const dirt = [...w.cells.entries()].filter(([, n]) => n === 'dirt').map(([k]) => k);
    assert.ok(dirt.length > 0, 'abort left scaffold');
    const dugBefore = w.dug.length;
    const r2 = await run('place', { x: 1, y: -54, z: 3, block: 'oak_planks' });
    const res = r2.details.result ?? r2.details.facts ?? r2.details;
    assert.equal(res.earlierScaffold, undefined);
    for (const k of dirt) assert.equal(w.cells.get(k), 'dirt', 'left scaffold untouched: ' + k);
    assert.equal(w.dug.length, dugBefore);
});
test('place_line margin follows the real action deadline (timeout_ms)', async () => {
    const w = makeWorld(floor, { at: [0.5, -60, 0.5] });
    const realNow = Date.now;
    let shift = 0;
    const realPlace = w.b.placeBlock;
    w.b.placeBlock = async (ref, face) => {
        await realPlace(ref, face);
        shift = 16000;
    };
    Date.now = () => realNow() + shift;
    try {
        const r = await w.run('place_line', {
            block: 'oak_planks',
            x: 2,
            y: -60,
            z: 0,
            axis: 'z',
            count: 3,
            timeout_ms: 30000,
        });
        assert.equal(r.details.result.stoppedEarly, 'deadline_margin');
        assert.equal(r.details.result.placedCount, 1);
    } finally {
        Date.now = realNow;
    }
});
test('place_box walls: builds only the side cells bottom-up, leaves leave_open cells empty, skips present ones', async () => {
    const w = makeWorld([...floor, [2, -60, 2, 'oak_planks']], { at: [-5.5, -60, -5.5] });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -60,
        z1: 0,
        x2: 2,
        y2: -59,
        z2: 2,
        shape: 'walls',
        leave_open: [{ x: 1, y: -60, z: 0 }],
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    const res = r.details.result;
    assert.equal(res.cells, 15); // 8 side cells per layer x 2 layers, minus the doorway cell
    assert.equal(res.alreadyThere, 1);
    assert.equal(res.placedCount, 14);
    assert.equal(res.remaining, 0);
    assert.equal(w.cells.get('1,-60,1'), undefined, 'interior stays empty');
    assert.equal(w.cells.get('1,-60,0'), undefined, 'doorway stays empty');
    const order = w.placed.filter(p => p.endsWith(',-60,0') || p.includes(',-59,'));
    assert.ok(order.findIndex(p => p.includes(',-59,')) > w.placed.findIndex(p => p.includes(',-60,')));
});
test('place_box refuses boxes over 160 cells with a hint to split', async () => {
    const w = makeWorld(floor);
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -60,
        z1: 0,
        x2: 9,
        y2: -59,
        z2: 9,
        shape: 'solid',
    });
    assert.equal(failureCode(r), 'validation');
    assert.match(r.content[0].text, /Split it/);
});
test('place_box stops when out of the block and reports how many are still needed', async () => {
    const w = makeWorld(floor, { item: false, mode: 'survival' });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -60,
        z1: 0,
        x2: 1,
        y2: -60,
        z2: 1,
        shape: 'solid',
    });
    assert.equal(failureCode(r), 'missing_item', JSON.stringify(r.details).slice(0, 400));
    assert.equal(r.details.facts.need, 4);
});
test('place_box leaves cells holding logs alone and refuses a box that is mostly obstructed', async () => {
    const w = makeWorld([...floor, [0, -60, 0, 'oak_log']], { at: [-5.5, -60, -5.5] });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -60,
        z1: 0,
        x2: 2,
        y2: -60,
        z2: 0,
        shape: 'solid',
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 500));
    assert.equal(r.details.result.obstructedCount, 1);
    assert.equal(r.details.result.placedCount, 2);
    assert.equal(w.cells.get('0,-60,0'), 'oak_log');
    const logs = [0, 1, 2].map(x => [x, -60, 3, 'oak_log']);
    const v = makeWorld([...floor, ...logs], { at: [-5.5, -60, -5.5] });
    const bad = await v.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -60,
        z1: 3,
        x2: 3,
        y2: -60,
        z2: 3,
        shape: 'solid',
    });
    assert.equal(failureCode(bad), 'occupied_target');
    assert.match(bad.content[0].text, /clear site/);
});
test('a roof over walls that stop short says to finish the walls, not to move down', async () => {
    // Walls round 0..4 x 0..4 from y=-60 to y=-58, with the top layer missing along x=0.
    const wall = [];
    for (let x = 0; x <= 4; x++)
        for (let z = 0; z <= 4; z++)
            for (let y = -60; y <= -58; y++)
                if ((x === 0 || x === 4 || z === 0 || z === 4) && !(x === 0 && y === -58))
                    wall.push([x, y, z, 'oak_planks']);
    const ours = new Set(wall.map(([x, y, z]) => `${x},${y},${z}`));
    const built = { has: p => ours.has(`${p.x},${p.y},${p.z}`), builder: () => 'Ada' };
    const w = makeWorld([...floor, ...wall], { at: [2.5, -60, -3.5], built, path: () => 'noPath' });
    w.b.inventory.items = () => [{ name: 'oak_planks', type: 1, count: 64, slot: 36 }];
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -57,
        z1: 0,
        x2: 4,
        y2: -57,
        z2: 4,
        shape: 'solid',
    });
    const text = r.content[0].text;
    assert.doesNotMatch(text, /Use y1=/);
    assert.match(text, /layer under this box is not finished/);
    assert.match(text, /0,-58,/);
});

test('a roof over walls on a slope leaves the room below empty', async () => {
    // Walls round 0..4 x 0..4 at y=-60..-59 on flat ground; a dirt hill pokes into the roof layer at x=4.
    const wall = [];
    for (let x = 0; x <= 4; x++)
        for (let z = 0; z <= 4; z++)
            for (let y = -60; y <= -59; y++)
                if (x === 0 || x === 4 || z === 0 || z === 4) wall.push([x, y, z, 'oak_planks']);
    const ours = new Set(wall.map(([x, y, z]) => `${x},${y},${z}`));
    const built = { has: p => ours.has(`${p.x},${p.y},${p.z}`), builder: () => 'Ada' };
    const hill = [];
    for (let z = 0; z <= 4; z++) hill.push([5, -60, z, 'dirt'], [5, -59, z, 'dirt'], [5, -58, z, 'dirt']);
    const w = makeWorld([...floor, ...wall, ...hill], { at: [2.5, -60, -3.5], built });
    w.b.inventory.items = () => [{ name: 'oak_planks', type: 1, count: 64, slot: 36 }];
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -58,
        z1: 0,
        x2: 5,
        y2: -58,
        z2: 4,
        shape: 'solid',
    });
    assert.equal(r.details.result?.foundation, undefined, JSON.stringify(r.details).slice(0, 500));
    for (const [x, y, z] of [
        [2, -60, 2],
        [2, -59, 2],
        [1, -60, 3],
    ])
        assert.equal(w.cells.get(`${x},${y},${z}`), undefined, `${x},${y},${z} stays empty`);
});

test('place_box over open air says where the ground under the box is', async () => {
    const w = makeWorld(floor, { at: [-5.5, -60, -5.5] });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -57,
        z1: 0,
        x2: 2,
        y2: -57,
        z2: 2,
        shape: 'walls',
    });
    assert.equal(failureCode(r), 'action_failed', JSON.stringify(r.details).slice(0, 500));
    assert.match(r.content[0].text, /ground under this box is at y=-61\. Use y1=-60/);
});
test('place_box with the whole box inside the ground refuses fast and gives the surface height', async () => {
    const hill = [];
    for (let x = -1; x <= 4; x++)
        for (let z = -1; z <= 4; z++) for (let y = -60; y <= -58; y++) hill.push([x, y, z, 'dirt']);
    const w = makeWorld([...floor, ...hill], { at: [-5.5, -60, -5.5] });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -60,
        z1: 0,
        x2: 2,
        y2: -59,
        z2: 2,
        shape: 'walls',
    });
    assert.equal(failureCode(r), 'occupied_target', JSON.stringify(r.details).slice(0, 500));
    assert.match(r.content[0].text, /whole box is underground.*surface here is at y=-58; start at y1=-57/);
    assert.deepEqual(w.dug, []);
});

test("place_box refuses a box whose new wall cuts through a teammate's house, but allows finishing or roofing it", async () => {
    // Bram's house: walls x 0..4, z 0..4, y -60..-58 (all four sides).
    const theirs = new Map();
    for (let x = 0; x <= 4; x++)
        for (let z = 0; z <= 4; z++)
            for (let y = -60; y <= -58; y++)
                if (x === 0 || x === 4 || z === 0 || z === 4) theirs.set(`${x},${y},${z}`, 'oak_planks');
    const built = {
        has: p => theirs.has(`${p.x},${p.y},${p.z}`),
        builder: p => (theirs.has(`${p.x},${p.y},${p.z}`) ? 'Bram' : null),
        areaOf: who =>
            who === 'Bram' ? { blocks: theirs.size, from: { x: 0, y: -60, z: 0 }, to: { x: 4, y: -58, z: 4 } } : null,
    };
    const blocks = [...floor, ...[...theirs.keys()].map(k => [...k.split(',').map(Number), 'oak_planks'])];
    // Shifted one block west: its east wall (x=3) runs through Bram's room.
    let w = makeWorld(blocks, { at: [-6.5, -60, -6.5], built });
    let r = await w.run('place_box', {
        block: 'oak_planks',
        x1: -1,
        y1: -60,
        z1: 0,
        x2: 3,
        y2: -58,
        z2: 4,
        shape: 'walls',
    });
    assert.equal(failureCode(r), 'occupied_target', JSON.stringify(r.details).slice(0, 400));
    assert.match(r.content[0].text, /cuts through what Bram built/);
    assert.equal(w.placed.length, 0);
    // Roofing Bram's house (the layer above his walls) is help.
    w = makeWorld(blocks, { at: [-6.5, -60, -6.5], built });
    r = await w.run('place_box', { block: 'oak_planks', x1: 0, y1: -57, z1: 0, x2: 4, y2: -57, z2: 4, shape: 'solid' });
    assert.doesNotMatch(r.content[0].text, /cuts through/);
    // Finishing his walls with his own box is help too.
    w = makeWorld(
        blocks.filter(b => !(b[0] === 2 && b[2] === 0 && b[1] === -58)),
        { at: [-6.5, -60, -6.5], built },
    );
    r = await w.run('place_box', { block: 'oak_planks', x1: 0, y1: -60, z1: 0, x2: 4, y2: -58, z2: 4, shape: 'walls' });
    assert.doesNotMatch(r.content[0].text, /cuts through/);
});

test('place_box refuses a box that overlaps blocks a teammate built, naming them', async () => {
    const theirs = new Set(['1,-60,0', '1,-59,0']);
    const built = {
        has: p => theirs.has(`${p.x},${p.y},${p.z}`),
        builder: p => (theirs.has(`${p.x},${p.y},${p.z}`) ? 'Bram' : null),
    };
    const w = makeWorld([...floor, [1, -60, 0, 'birch_planks'], [1, -59, 0, 'birch_planks']], {
        at: [-5.5, -60, -5.5],
        built,
    });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -60,
        z1: 0,
        x2: 2,
        y2: -59,
        z2: 2,
        shape: 'walls',
    });
    assert.equal(failureCode(r), 'occupied_target');
    assert.match(r.content[0].text, /overlaps what Bram built/);
    assert.equal(w.placed.length, 0);
});

test('place_box lays a foundation under the low side of a gentle slope', async () => {
    const step = [];
    for (let x = 0; x <= 2; x++) for (let z = 0; z <= 2; z++) if (x === 0) step.push([x, -60, z, 'dirt']);
    const w = makeWorld([...floor, ...step], { at: [-5.5, -60, -5.5] });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -59,
        z1: 0,
        x2: 2,
        y2: -59,
        z2: 2,
        shape: 'walls',
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.equal(r.details.result.foundation, 5); // the walls' cells over the low part (x=1,2) get one block below
    assert.equal(w.cells.get('2,-60,2'), 'oak_planks');
    assert.equal(w.cells.get('1,-60,1'), undefined, 'interior gets no foundation');
});

test('place_box walls over a hillside dip go down to the ground, not just two blocks', async () => {
    // Ground at y=-61, except a dip under x=2 where it is at y=-65: the walls start at y=-59.
    const ground = floor.filter(([x, , z]) => x !== 2);
    for (let z = -5; z <= 5; z++) ground.push([2, -65, z]);
    const w = makeWorld(ground, { at: [-5.5, -60, -5.5] });
    w.b.inventory.items = () => [{ name: 'oak_planks', type: 1, count: 64, slot: 36 }];
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -59,
        z1: 0,
        x2: 2,
        y2: -58,
        z2: 2,
        shape: 'walls',
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    for (const y of [-64, -63, -62, -61, -60]) assert.equal(w.cells.get(`2,${y},0`), 'oak_planks', `2,${y},0`);
    assert.equal(r.details.result.bottomOverAir, undefined);
});

test('place_box walls started a block above flat ground get a foundation all round, not a gap', async () => {
    const w = makeWorld([...floor], { at: [-5.5, -60, -5.5] });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -59,
        z1: 0,
        x2: 2,
        y2: -58,
        z2: 2,
        shape: 'walls',
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.equal(r.details.result.foundation, 8);
    assert.equal(w.cells.get('0,-60,0'), 'oak_planks');
    assert.equal(w.cells.get('1,-60,1'), undefined, 'interior gets no foundation');
});

test('place_box says when bottom blocks are over air, held up only by their neighbours', async () => {
    // Ground at y=-61; a dirt pillar up to y=-58 under one end of a plank row at y=-57.
    const pillar = [-60, -59, -58].map(y => [0, y, 0, 'dirt']);
    const row = [0, 1, 2].map(x => [x, -57, 0, 'oak_planks']);
    const w = makeWorld([...floor, ...pillar, ...row], { at: [-3.5, -60, -3.5] });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -57,
        z1: 0,
        x2: 2,
        y2: -57,
        z2: 0,
        shape: 'solid',
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.equal(r.details.result.bottomOverAir, 2);
    assert.deepEqual(r.details.result.bottomOverAirAt.map(c => c.x).sort(), [1, 2]);
    assert.match(r.details.result.hint, /floats/);
});

test('place_box on a hillside follows the ground: cells inside the hill count as filled', async () => {
    // Ground rises two blocks on the x=0 side; a wall box from y=-60 to -57 is half in the hill there.
    const hill = [];
    for (let z = -1; z <= 3; z++) for (let y = -60; y <= -59; y++) hill.push([0, y, z, 'dirt']);
    const w = makeWorld([...floor, ...hill], { at: [-5.5, -60, -5.5] });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -60,
        z1: 0,
        x2: 2,
        y2: -57,
        z2: 2,
        shape: 'walls',
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.equal(r.details.result.groundFilled, 6); // the hill's dirt in the x=0 wall (y=-60 and -59, z=0..2)
    assert.equal(w.cells.get('0,-58,1'), 'oak_planks');
    assert.equal(w.cells.get('2,-60,2'), 'oak_planks');
    assert.deepEqual(w.dug, []);
});

test('place_box clears leaves in its cells instead of refusing the box', async () => {
    const canopy = [];
    for (let x = 0; x <= 2; x++) canopy.push([x, -60, 0, 'oak_leaves']);
    const w = makeWorld([...floor, ...canopy], { at: [0.5, -60, -2.5] });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -60,
        z1: 0,
        x2: 2,
        y2: -60,
        z2: 0,
        shape: 'solid',
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.equal(r.details.result.obstructedCount, undefined);
    for (const x of [0, 1, 2]) assert.equal(w.cells.get(`${x},-60,0`), 'oak_planks');
});

test('place_box roof over walls lays no foundation inside the room', async () => {
    // Walls of a 3x3 room (y=-60..-59) built from planks; the roof box sits on them at y=-58.
    const walls = [];
    for (let x = 0; x <= 2; x++)
        for (let z = 0; z <= 2; z++)
            if (x !== 1 || z !== 1) for (let y = -60; y <= -59; y++) walls.push([x, y, z, 'oak_planks']);
    const w = makeWorld([...floor, ...walls], { at: [-5.5, -60, -5.5] });
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -58,
        z1: 0,
        x2: 2,
        y2: -58,
        z2: 2,
        shape: 'solid',
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.equal(r.details.result.foundation, undefined);
    assert.equal(w.cells.get('1,-60,1'), undefined, 'room stays empty');
    assert.equal(w.cells.get('1,-58,1'), 'oak_planks');
});

test('shelter digs three blocks down into the ground and seals the opening above your head', async () => {
    const ground = [];
    for (let x = -3; x <= 3; x++)
        for (let z = -3; z <= 3; z++) for (let y = -60; y <= -56; y++) ground.push([x, y, z, 'dirt']);
    const w = makeWorld([...floor, ...ground], { mode: 'survival', at: [0.5, -55, 0.5] });
    w.b.inventory.items = () => [{ name: 'oak_planks', type: 1, count: 5, slot: 36 }];
    const r = await w.run('shelter', {});
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.deepEqual(w.dug, ['0,-56,0', '0,-57,0', '0,-58,0']);
    assert.equal(Math.floor(w.b.entity.position.y), -58);
    assert.ok(w.cells.has('0,-56,0'), 'opening sealed');
    assert.equal(r.details.result.sheltered, true);
});

test('shelter refuses where the pocket would open into a cave', async () => {
    const ground = [];
    for (let x = -3; x <= 3; x++)
        for (let z = -3; z <= 3; z++) for (let y = -58; y <= -56; y++) ground.push([x, y, z, 'dirt']);
    const w = makeWorld([...floor, ...ground], { mode: 'survival', at: [0.5, -55, 0.5] });
    w.b.inventory.items = () => [{ name: 'dirt', type: 1, count: 5, slot: 36 }];
    const r = await w.run('shelter', {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /cave or water/);
    assert.deepEqual(w.dug, []);
});

test('place_box and shelter are only offered when the config opts in', () => {
    const plain = createGameTools({
        bot: makeWorld(floor).b,
        perception,
        skills: survival,
        observe: async () => ({ state: {} }),
    });
    assert.ok(!plain.some(t => t.name === 'place_box' || t.name === 'shelter'));
    assert.ok(makeWorld(floor).tools.some(t => t.name === 'place_box'));
});

test('place into a cell buried in the ground says where the surface is, without digging', async () => {
    const hill = [];
    for (let y = -60; y <= -58; y++) hill.push([3, y, 0, 'dirt']);
    const w = makeWorld([...floor, ...hill], { mode: 'survival' });
    const r = await w.run('place', { block: 'oak_planks', x: 3, y: -60, z: 0 });
    assert.equal(failureCode(r), 'occupied_target');
    assert.match(r.content[0].text, /inside the ground .*surface there is at y=-58, so y=-57 would sit on the ground/);
    assert.deepEqual(w.dug, []);
});
test('natural block covered by a built block fails at once instead of digging', async () => {
    const w = makeWorld([...floor, [1, -60, 0, 'dirt'], [1, -59, 0, 'oak_planks']]);
    const r = await w.run('place', { x: 1, y: -60, z: 0, block: 'oak_planks' });
    assert.equal(failureCode(r), 'occupied_target');
    assert.match(r.details.facts.reason, /covered by oak_planks at y=-59/);
    assert.equal(r.details.facts.next, 'place(1,-58,0,oak_planks)');
    assert.deepEqual(w.dug, []);
});
test('gather climbs from the ground to a log level with you across the canopy you stand on', async () => {
    // You stand on a leaf platform 5 up; the log is one above your feet but 5 blocks across open air.
    const canopy = [];
    for (let x = 3; x <= 6; x++) for (let z = 0; z <= 1; z++) canopy.push([x, -56, z, 'oak_leaves']);
    let w;
    w = makeWorld([...floor, ...canopy, [0, -54, 3, 'oak_log']], {
        mode: 'survival',
        at: [5.5, -55, 0.5],
        world: {
            getNearestBlocks: (bot, types) =>
                [...w.cells]
                    .filter(([, n]) => types.includes(n))
                    .map(([k]) => bot.blockAt(new Vec3(...k.split(',').map(Number)))),
        },
    });
    const walk = w.b.pathfinder.goto;
    w.b.pathfinder.goto = async goal => {
        if (goal.y == null || goal.y > -60) throw new Error('Took to long to decide path to goal!');
        return walk(goal);
    };
    let logs = 6;
    w.b.inventory.items = () => (logs > 0 ? [{ name: 'oak_log', type: 1, count: logs, slot: 36 }] : []);
    w.b.findBlocks = () =>
        [...w.cells].filter(([, n]) => n.endsWith('_log')).map(([k]) => new Vec3(...k.split(',').map(Number)));
    const r = await w.run('gather', { block: 'oak_log', count: 1 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.equal(r.details.result.mined, 1);
    assert.ok(w.dug.includes('0,-54,3'), JSON.stringify(w.dug));
});
test('gather up a scaffold cuts the other floating logs in reach before taking the tower down', async () => {
    // A hanging trunk top: three logs stacked 7..9 above the floor.
    let w;
    w = makeWorld([...floor, [0, -54, 3, 'oak_log'], [0, -53, 3, 'oak_log'], [0, -52, 3, 'oak_log']], {
        mode: 'survival',
        at: [0.5, -60, 1.5],
        world: {
            getNearestBlocks: (bot, types) =>
                [...w.cells]
                    .filter(([, n]) => types.includes(n))
                    .map(([k]) => bot.blockAt(new Vec3(...k.split(',').map(Number)))),
        },
    });
    const walk = w.b.pathfinder.goto;
    w.b.pathfinder.goto = async goal => {
        if (goal.y == null || goal.y > -60) throw new Error('No path to the goal!');
        return walk(goal);
    };
    let logs = 6;
    w.b.inventory.items = () => (logs > 0 ? [{ name: 'oak_log', type: 1, count: logs, slot: 36 }] : []);
    w.b.findBlocks = () =>
        [...w.cells].filter(([, n]) => n.endsWith('_log')).map(([k]) => new Vec3(...k.split(',').map(Number)));
    const r = await w.run('gather', { block: 'oak_log', count: 3 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    const res = r.details.result;
    assert.equal(res.mined, 3, JSON.stringify(res));
    assert.equal(res.scaffoldClimbs?.length, 1, `one tower for all three: ${JSON.stringify(res.scaffoldClimbs)}`);
    assert.ok(!['0,-54,3', '0,-53,3', '0,-52,3'].some(k => w.cells.get(k) === 'oak_log'), 'all three cut');
});
test('gather climbs a scaffold of the logs you carry to a floating log, cuts it and takes the tower down', async () => {
    // The top of a tree whose trunk was cut: one log 7 above the floor with air beneath it.
    let w;
    w = makeWorld([...floor, [0, -54, 3, 'oak_log']], {
        mode: 'survival',
        at: [0.5, -60, 1.5],
        world: {
            getNearestBlocks: (bot, types) =>
                [...w.cells]
                    .filter(([, n]) => types.includes(n))
                    .map(([k]) => bot.blockAt(new Vec3(...k.split(',').map(Number)))),
        },
    });
    // Only spots on the floor can be walked to; the log itself is out of reach from there.
    const walk = w.b.pathfinder.goto;
    w.b.pathfinder.goto = async goal => {
        if (goal.y == null || goal.y > -60) throw new Error('No path to the goal!');
        return walk(goal);
    };
    let logs = 6;
    w.b.inventory.items = () => (logs > 0 ? [{ name: 'oak_log', type: 1, count: logs, slot: 36 }] : []);
    w.b.findBlocks = () =>
        [...w.cells].filter(([, n]) => n.endsWith('_log')).map(([k]) => new Vec3(...k.split(',').map(Number)));
    const r = await w.run('gather', { block: 'oak_log', count: 1 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    const res = r.details.result;
    assert.equal(res.mined, 1, JSON.stringify(res));
    assert.equal(res.scaffoldClimbs?.[0]?.scaffold, 'oak_log', JSON.stringify(res));
    assert.equal(res.scaffoldClimbs[0].removed, res.scaffoldClimbs[0].placed);
    assert.ok(w.dug.includes('0,-54,3'), JSON.stringify(w.dug));
    assert.ok(![...w.cells.values()].includes('oak_log'), 'no log or scaffold left standing');
    assert.ok(!w.log.some(l => /towers=true/.test(l)), 'the pathfinder never pillars on its own');
});
test('the gather scaffold cuts through leaves in its column on the way up', async () => {
    // A layer of canopy 3 above the floor around and under the floating log.
    const canopy = [];
    for (let x = -1; x <= 1; x++) for (let z = 2; z <= 4; z++) canopy.push([x, -58, z, 'oak_leaves']);
    // The top of a tree whose trunk was cut: one log 7 above the floor with air beneath it.
    let w;
    w = makeWorld([...floor, [0, -54, 3, 'oak_log'], ...canopy], {
        mode: 'survival',
        at: [0.5, -60, 1.5],
        world: {
            getNearestBlocks: (bot, types) =>
                [...w.cells]
                    .filter(([, n]) => types.includes(n))
                    .map(([k]) => bot.blockAt(new Vec3(...k.split(',').map(Number)))),
        },
    });
    // Only spots on the floor can be walked to; the log itself is out of reach from there.
    const walk = w.b.pathfinder.goto;
    w.b.pathfinder.goto = async goal => {
        if (goal.y == null || goal.y > -60) throw new Error('No path to the goal!');
        return walk(goal);
    };
    let logs = 6;
    w.b.inventory.items = () => (logs > 0 ? [{ name: 'oak_log', type: 1, count: logs, slot: 36 }] : []);
    w.b.findBlocks = () =>
        [...w.cells].filter(([, n]) => n.endsWith('_log')).map(([k]) => new Vec3(...k.split(',').map(Number)));
    const r = await w.run('gather', { block: 'oak_log', count: 1 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    const res = r.details.result;
    assert.equal(res.mined, 1, JSON.stringify(res));
    assert.equal(res.scaffoldClimbs?.[0]?.scaffold, 'oak_log', JSON.stringify(res));
    assert.equal(res.scaffoldClimbs[0].removed, res.scaffoldClimbs[0].placed);
    assert.ok(w.dug.includes('0,-54,3'), JSON.stringify(w.dug));
    assert.ok(![...w.cells.values()].includes('oak_log'), 'no log or scaffold left standing');
    assert.ok(w.dug.includes('0,-58,3'), JSON.stringify(w.dug));
});

test('place_box walls sunk a block into the ground say the room inside is lower than the walls', async () => {
    // A mound one block above the floor where the walls go: their bottom layer y=-60 is in the ground.
    const ground = [...floor];
    for (let x = 0; x <= 4; x++) for (let z = 0; z <= 4; z++) ground.push([x, -60, z]);
    const w = makeWorld(ground, { at: [-5.5, -60, -5.5] });
    w.b.inventory.items = () => [{ name: 'oak_planks', type: 1, count: 64, slot: 36 }];
    const r = await w.run('place_box', {
        block: 'oak_planks',
        x1: 0,
        y1: -60,
        z1: 0,
        x2: 4,
        y2: -59,
        z2: 4,
        shape: 'walls',
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 600));
    assert.equal(r.details.result.headroom, 1, JSON.stringify(r.details.result).slice(0, 600));
    assert.match(r.details.result.sunkHint, /1 block\(s\) high/);
});
