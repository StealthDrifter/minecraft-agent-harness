import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import * as perception from '../../src/skills/perception.js';
import * as survival from '../../src/skills/survival.js';
import { createGameTools, failureCode } from '../../src/tools/game-tools.js';
import minecraftData from 'minecraft-data';
import prismarineRecipe from 'prismarine-recipe';
const registry = minecraftData('1.21.4');
const { Recipe } = prismarineRecipe(registry);
const key = p => `${p.x},${p.y},${p.z}`;

function makeWorld(extra = [], inv = {}, { furnace, chest, staleInv, bounce, players } = {}) {
    const cells = new Map();
    for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) cells.set(key({ x, y: -61, z }), 'grass_block');
    for (const [x, y, z, n] of extra) cells.set(key({ x, y, z }), n);
    const block = p => {
        const n = cells.get(key(p)) ?? 'air';
        return {
            name: n,
            position: new Vec3(p.x, p.y, p.z),
            shapes: n === 'air' ? [] : [[0, 0, 0, 1, 1, 1]],
            boundingBox: n === 'air' ? 'empty' : 'block',
            transparent: n === 'air' || /glass|leaves/.test(n),
            canHarvest: () => true,
        };
    };
    const counts = { ...inv };
    const items = () =>
        Object.entries(counts)
            .filter(([, c]) => c > 0)
            .map(([name, count], slot) => ({ name, count, slot: 36 + slot, type: registry.itemsByName[name].id }));
    const log = [];
    let held = null;
    const b = {
        username: 'T',
        game: { gameMode: 'survival' },
        pi_game_mode: 'survival',
        version: '1.21.4',
        registry,
        entity: { id: 1, position: new Vec3(0.5, -60, 0.5), eyeHeight: 1.62, yaw: 0, pitch: 0, onGround: true },
        entities: {},
        inventory: {
            items,
            slots: new Array(46).fill(null),
            findInventoryItem: n => items().find(i => i.name === n) ?? null,
        },
        world: { getBlock: p => block(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))) },
        pathfinder: {
            setMovements() {},
            setGoal() {},
            stop() {},
            getPathTo: () => ({ status: 'success', path: [] }),
            goto: async goal => {
                const g = goal.pos ?? goal;
                log.push(`GOTO ${g.x},${g.y},${g.z}`);
                b.entity.position = new Vec3(g.x - 1.5, g.y, g.z + 0.5);
            },
        },
        players: players ?? {},
        look: async () => {},
        toss: async (type, _m, n) => {
            const nm = registry.items[type].name;
            counts[nm] -= n;
            log.push(`TOSS ${n} ${nm}`);
            if (bounce)
                setTimeout(() => {
                    counts[nm] += bounce;
                }, 200);
        },
        clearControlStates() {},
        stopDigging() {},
        deactivateItem() {},
        setControlState() {},
        chat() {},
        equip: async it => {
            held = typeof it === 'string' ? it : it?.name;
        },
        lookAt: async () => {},
        get heldItem() {
            return held ? { type: registry.itemsByName[held]?.id, name: held } : null;
        },
        placeBlock: async (ref, face) => {
            const t = ref.position.plus(face);
            cells.set(key(t), held);
            counts[held]--;
            log.push(`PLACE ${held} ${key(t)}`);
        },
        dig: async blk => {
            const n = cells.get(key(blk.position));
            cells.delete(key(blk.position));
            log.push(`DIG ${n}`);
            counts[n] = (counts[n] ?? 0) + 1;
        },
        recipesAll: id => Recipe.find(id, null),
        recipesFor: (id, _m, _n, table) =>
            recipesFor(id, table).map(r => ({
                ...r,
                delta: [
                    ...Object.entries(r.use).map(([u, c]) => ({ id: registry.itemsByName[u].id, count: -c })),
                    { id, count: r.result.count },
                ],
            })),
        craft: async (r, _n, table) => {
            for (const [n, c] of Object.entries(r.use)) counts[n] -= c;
            const n = registry.items[r.result.id].name;
            counts[n] = (counts[n] ?? 0) + 1;
            log.push(`CRAFT ${n} table=${Boolean(table)}`);
        },
    };
    function recipesFor(id, table) {
        const n = registry.items[id].name;
        if (n === 'crafting_table')
            return (counts.oak_planks ?? 0) >= 4 ? [{ result: { id, count: 1 }, use: { oak_planks: 4 } }] : [];
        if (n === 'furnace')
            return table && (counts.cobblestone ?? 0) >= 8
                ? [{ result: { id, count: 1 }, use: { cobblestone: 8 } }]
                : [];
        if (n === 'wooden_pickaxe')
            return table && (counts.oak_planks ?? 0) >= 3 && (counts.stick ?? 0) >= 2
                ? [{ result: { id, count: 1 }, use: { oak_planks: 3, stick: 2 } }]
                : [];
        return [];
    }
    if (furnace) {
        const f = { input: null, fuel: null, output: null };
        b.openFurnace = async () => ({
            fuel: 0,
            inputItem: () => f.input,
            fuelItem: () => f.fuel,
            outputItem: () => {
                if (f.input && f.fuel) {
                    f.output = { name: furnace, count: (f.output?.count ?? 0) + f.input.count };
                    f.input = null;
                    f.fuel.count--;
                    if (!f.fuel.count) f.fuel = null;
                }
                return f.output;
            },
            putInput: async (type, _m, n) => {
                const name = registry.items[type].name;
                counts[name] -= n;
                f.input = { name, count: n };
            },
            putFuel: async (type, _m, n) => {
                const name = registry.items[type].name;
                counts[name] -= n;
                f.fuel = { name, count: n };
            },
            takeOutput: async () => {
                const o = f.output;
                f.output = null;
                counts[o.name] = (counts[o.name] ?? 0) + o.count;
                return o;
            },
            takeInput: async () => {
                const o = f.input;
                f.input = null;
                counts[o.name] += o.count;
                return o;
            },
            takeFuel: async () => {
                const o = f.fuel;
                f.fuel = null;
                counts[o.name] += o.count;
                return o;
            },
            close: () => log.push('CLOSE furnace'),
        });
    }
    if (chest) {
        const box = { ...chest };
        const pending = [];
        const inv = fn => (staleInv ? pending.push(fn) : fn());
        b.openContainer = async () => ({
            containerItems: () =>
                Object.entries(box)
                    .filter(([, c]) => c > 0)
                    .map(([name, count]) => ({ name, count })),
            deposit: async (type, _m, n) => {
                const name = registry.items[type].name;
                inv(() => {
                    counts[name] -= n;
                });
                box[name] = (box[name] ?? 0) + n;
            },
            withdraw: async (type, _m, n) => {
                const name = registry.items[type].name;
                box[name] -= n;
                inv(() => {
                    counts[name] = (counts[name] ?? 0) + n;
                });
            },
            close: () => {
                pending.splice(0).forEach(f => f());
                log.push('CLOSE chest');
            },
        });
    }
    b.blockAt = p => block(p);
    const world = {
        getNearestBlocks: (_b, names, range) =>
            [...cells.entries()]
                .filter(([, n]) => [names].flat().includes(n))
                .map(([k]) => block(Object.fromEntries(k.split(',').map((v, i) => ['xyz'[i], Number(v)]))))
                .filter(bl => bl.position.distanceTo(b.entity.position) <= range)
                .sort((p, q) => p.position.distanceTo(b.entity.position) - q.position.distanceTo(b.entity.position)),
    };
    const tools = createGameTools({
        bot: b,
        perception,
        world,
        skills: survival,
        observe: async () => ({ state: {}, frame: null }),
    });
    return { b, cells, counts, log, run: (n, a) => tools.find(t => t.name === n).execute('id', a), tools };
}

test('craft places a table from inventory when the recipe needs one, crafts, then picks the table back up', async () => {
    const w = makeWorld([], { oak_planks: 3, stick: 2, crafting_table: 1 });
    const r = await w.run('craft', { item: 'wooden_pickaxe', count: 1 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.equal(w.counts.wooden_pickaxe, 1);
    assert.equal(r.details.result.craftingTable.recovered, true);
    assert.equal(w.counts.crafting_table, 1);
    assert.ok(
        w.log.some(l => l.startsWith('PLACE crafting_table')) && w.log.includes('DIG crafting_table'),
        w.log.join('|'),
    );
    assert.ok(![...w.cells.values()].includes('crafting_table'));
});

test('craft with no table anywhere crafts one from 4 planks first; keep_table leaves it placed', async () => {
    const w = makeWorld([], { oak_planks: 7, stick: 2 });
    const r = await w.run('craft', { item: 'wooden_pickaxe', count: 1, keep_table: true });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.equal(w.counts.wooden_pickaxe, 1);
    assert.match(r.details.result.steps.join(' '), /crafted a crafting_table from 4 planks/);
    assert.ok(r.details.result.craftingTable.left);
    assert.ok([...w.cells.values()].includes('crafting_table'));
});

test('craft does not make a table when the planks left after it would not cover the item', async () => {
    const w = makeWorld([], { oak_planks: 5, stick: 2 });
    const r = await w.run('craft', { item: 'wooden_pickaxe', count: 1 });
    assert.equal(r.isError, true, JSON.stringify(r));
    assert.equal(failureCode(r), 'missing_item');
    assert.match(r.content[0].text, /Together that is 7 oak_planks, 2 stick; you have 5 oak_planks, 2 stick/);
    assert.equal(w.counts.oak_planks, 5, 'nothing spent');
    assert.ok(!w.counts.crafting_table);
    assert.ok(!w.log.some(l => l.startsWith('PLACE')));
});

test('craft walks to a table within 24 blocks instead of placing one', async () => {
    const w = makeWorld([[6, -60, 6, 'crafting_table']], { oak_planks: 3, stick: 2 });
    const r = await w.run('craft', { item: 'wooden_pickaxe', count: 1 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.match(r.details.result.steps[0], /walked to the crafting_table at 6,-60,6/);
    assert.ok(!w.log.some(l => l.startsWith('PLACE')));
});

test('craft without table, table item or planks fails missing_support with a next step', async () => {
    const w = makeWorld([], { oak_planks: 3, stick: 2 });
    const r = await w.run('craft', { item: 'wooden_pickaxe', count: 1 });
    assert.equal(failureCode(r), 'missing_support');
    assert.match(r.details.error, /crafting table/);
});

test('smelt loads input and fuel into a nearby furnace, waits and collects the output', async () => {
    const w = makeWorld([[2, -60, 0, 'furnace']], { cobblestone: 8, oak_planks: 10 }, { furnace: 'stone' });
    const r = await w.run('smelt', { input: 'cobblestone', count: 8 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.deepEqual(r.details.result.collected, { stone: 8 });
    assert.equal(r.details.result.stillCooking, 0);
    assert.equal(w.counts.stone, 8);
    assert.equal(w.counts.oak_planks, 10 - Math.ceil(8 / 1.5));
    assert.ok(w.log.includes('CLOSE furnace'));
});

test('smelt refuses what a furnace cannot change, such as food already cooked', async () => {
    const w = makeWorld([[2, -60, 0, 'furnace']], { cooked_mutton: 3, oak_planks: 5 }, { furnace: 'stone' });
    const r = await w.run('smelt', { input: 'cooked_mutton', count: 3 });
    assert.equal(failureCode(r), 'validation');
    assert.match(r.details.error, /does not smelt or cook/);
    assert.equal(w.counts.cooked_mutton, 3);
    const raw = makeWorld([[2, -60, 0, 'furnace']], { mutton: 2, oak_planks: 5 }, { furnace: 'cooked_mutton' });
    assert.equal((await raw.run('smelt', { input: 'mutton', count: 2 })).isError, undefined);
});

test('smelt prefers coal and fails cleanly with no fuel', async () => {
    const w = makeWorld([[2, -60, 0, 'furnace']], { raw_iron: 3, coal: 2, oak_planks: 5 }, { furnace: 'iron_ingot' });
    const r = await w.run('smelt', { input: 'raw_iron', count: 3 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.equal(w.counts.coal, 1);
    assert.equal(w.counts.oak_planks, 5);
    const w2 = makeWorld([[2, -60, 0, 'furnace']], { sand: 4 }, { furnace: 'glass' });
    const r2 = await w2.run('smelt', { input: 'sand', count: 4 });
    assert.equal(failureCode(r2), 'missing_item');
    assert.match(r2.details.error, /No fuel/);
    assert.equal(w2.counts.sand, 4);
});

test('smelt with no furnace crafts one from cobblestone (placing a table), places it and smelts', async () => {
    const w = makeWorld([], { cobblestone: 12, oak_planks: 10 }, { furnace: 'stone' });
    const r = await w.run('smelt', { input: 'cobblestone', count: 4 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.match(r.details.result.steps.join(' | '), /crafted a furnace \| placed a furnace/);
    assert.equal(w.counts.stone, 4);
    assert.ok([...w.cells.values()].includes('furnace'));
    assert.ok(![...w.cells.values()].includes('crafting_table'));
});

test('deposit and withdraw move items by name and report contents', async () => {
    const w = makeWorld([[2, -60, 0, 'chest']], { cobblestone: 40, oak_log: 5 }, { chest: { oak_planks: 16 } });
    const d = await w.run('deposit', { item: 'cobblestone', count: 30 });
    assert.equal(d.isError, undefined, JSON.stringify(d.details));
    assert.equal(d.details.result.deposited, 30);
    assert.equal(w.counts.cobblestone, 10);
    assert.deepEqual(d.details.result.contents, { oak_planks: 16, cobblestone: 30 });
    const all = await w.run('deposit', { item: 'oak_log' });
    assert.equal(all.details.result.deposited, 5);
    const wd = await w.run('withdraw', { item: 'oak_planks' });
    assert.equal(wd.details.result.withdrawn, 16);
    assert.equal(w.counts.oak_planks, 16);
    const miss = await w.run('withdraw', { item: 'iron_ingot' });
    assert.equal(failureCode(miss), 'not_found');
    assert.match(miss.details.error, /holds: 30 cobblestone, 5 oak_log/);
    const none = await w.run('deposit', { item: 'diamond' });
    assert.equal(failureCode(none), 'missing_item');
    assert.equal(w.log.filter(l => l === 'CLOSE chest').length, 4);
});

test('a chest with a solid block on its lid fails at once with where the block is', async () => {
    const w = makeWorld(
        [
            [2, -60, 0, 'chest'],
            [2, -59, 0, 'stone'],
        ],
        { cobblestone: 10 },
        { chest: {} },
    );
    const d = await w.run('deposit', { item: 'cobblestone', x: 2, y: -60, z: 0 });
    assert.equal(failureCode(d), 'blocked', d.details.error);
    assert.match(d.details.error, /stone sits on its lid at 2,-59,0/);
    assert.equal(w.counts.cobblestone, 10);
    const glass = makeWorld(
        [
            [2, -60, 0, 'chest'],
            [2, -59, 0, 'glass'],
        ],
        { cobblestone: 10 },
        { chest: {} },
    );
    const ok = await glass.run('deposit', { item: 'cobblestone', x: 2, y: -60, z: 0 });
    assert.equal(ok.isError, undefined, JSON.stringify(ok.details));
});

test('deposit with no chest around says so; explicit coords must be a chest', async () => {
    const w = makeWorld([], { cobblestone: 4 }, { chest: {} });
    assert.equal(failureCode(await w.run('deposit', { item: 'cobblestone' })), 'not_found');
    const r = await w.run('deposit', { item: 'cobblestone', x: 1, y: -61, z: 0 });
    assert.equal(failureCode(r), 'validation');
    assert.match(r.details.error, /found grass_block/);
});

test('deposit/withdraw count from the chest when inventory updates lag until the window closes', async () => {
    const w = makeWorld([[2, -60, 0, 'chest']], { cobblestone: 40 }, { chest: { oak_planks: 16 }, staleInv: true });
    const d = await w.run('deposit', { item: 'cobblestone', count: 10 });
    assert.equal(d.isError, undefined, JSON.stringify(d.details));
    assert.equal(d.details.result.deposited, 10);
    assert.equal(d.details.result.note, undefined);
    assert.equal(w.counts.cobblestone, 30);
    const wd = await w.run('withdraw', { item: 'oak_planks', count: 16 });
    assert.equal(wd.isError, undefined, JSON.stringify(wd.details));
    assert.equal(wd.details.result.withdrawn, 16);
    assert.equal(wd.details.result.note, undefined);
    assert.equal(w.counts.oak_planks, 16);
});

test('break_block on a cell that is already air says so instead of failing', async () => {
    const w = makeWorld([], {});
    const r = await w.run('break_block', { x: 1, y: -60, z: 0 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.equal(r.details.result.alreadyEmpty, true);
    assert.match(r.details.result.note, /already air/);
});

test('break_block says what the broken block gave you', async () => {
    const w = makeWorld([[1, -60, 0, 'crafting_table']], {});
    w.b.tool = { equipForBlock: async () => {} };
    w.b.modes ??= { isOn: () => false };
    const r = await w.run('break_block', { x: 1, y: -60, z: 0 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.deepEqual(r.details.result, { broke: 'crafting_table', pickedUp: { crafting_table: 1 } });
});

test('drop_item tosses, backs away, and reports items that come back', async () => {
    const w = makeWorld([], { stick: 5 });
    const r = await w.run('drop_item', { item: 'stick', count: 5 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.equal(r.details.result.dropped, 5);
    assert.equal(r.details.result.pickedBackUp, undefined);
    assert.equal(w.counts.stick, 0);
    const w2 = makeWorld([], { stick: 5 }, { bounce: 2 });
    const r2 = await w2.run('drop_item', { item: 'stick', count: 5 });
    assert.equal(r2.details.result.pickedBackUp, 2);
    assert.match(r2.details.result.note, /landed back/);
});

test('drop_item without to says where the items lie and which players are how far from them', async () => {
    const tester = { username: 'Tester', entity: { position: new Vec3(4.5, -59, 0.5) } };
    const w = makeWorld([], { stick: 5 }, { players: { Tester: tester } });
    const toss = w.b.toss;
    w.b.toss = async (...args) => {
        await toss(...args);
        w.b.entities[99] = {
            name: 'item',
            position: new Vec3(0.6, -60, 1.2),
            getDroppedItem: () => ({ name: 'stick' }),
        };
    };
    const r = await w.run('drop_item', { item: 'stick', count: 5 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.deepEqual(r.details.result.lyingNear, { x: 1, y: -60, z: 1 });
    assert.deepEqual(r.details.result.playersNearTheItems, [{ name: 'Tester', distance: 4.1 }]);
});
test('drop_item to: says who picked the items up, not counting a teammate pile it walked over', async () => {
    const tester = { username: 'Tester', entity: { id: 7, username: 'Tester', position: new Vec3(1.5, -60, 0.5) } };
    const w = makeWorld([], { stick: 10 }, { players: { Tester: tester } });
    const handlers = {};
    w.b.on = (ev, fn) => (handlers[ev] ??= []).push(fn);
    w.b.removeListener = (ev, fn) => (handlers[ev] = (handlers[ev] ?? []).filter(f => f !== fn));
    const emit = (ev, ...args) => (handlers[ev] ?? []).forEach(f => f(...args));
    const toss = w.b.toss;
    w.b.toss = async (...args) => {
        await toss(...args);
        const ours = {
            id: 50,
            name: 'item',
            position: new Vec3(1, -60, 0.6),
            getDroppedItem: () => ({ name: 'stick', count: 10 }),
        };
        const pile = {
            id: 60,
            name: 'item',
            position: new Vec3(0, -60, 2),
            getDroppedItem: () => ({ name: 'stick', count: 10 }),
        };
        emit('itemDrop', ours);
        setTimeout(() => {
            w.counts.stick += 10;
            emit('playerCollect', w.b.entity, pile);
            emit('playerCollect', tester.entity, ours);
        }, 100);
    };
    const r = await w.run('drop_item', { item: 'stick', count: 10, to: 'Tester' });
    assert.equal(r.isError, undefined, JSON.stringify(r.details));
    assert.equal(r.details.result.pickedBackUp, undefined);
    assert.equal(r.details.result.status, '10 picked up by Tester');
    assert.deepEqual(r.details.result.pickedUpBy, { Tester: 10 });
});
test('drop_item to: unknown player fails without dropping; nearby player gets a give', async () => {
    const w = makeWorld([], { stick: 3 });
    const r = await w.run('drop_item', { item: 'stick', count: 3, to: 'Ada' });
    assert.equal(failureCode(r), 'not_found');
    assert.equal(w.counts.stick, 3);
    const ada = { username: 'Ada', entity: { position: new Vec3(1.5, -60, 0.5) } };
    const w2 = makeWorld([], { stick: 3 }, { players: { Ada: ada } });
    const r2 = await w2.run('drop_item', { item: 'stick', count: 3, to: 'ada' });
    assert.equal(r2.isError, undefined, JSON.stringify(r2.details));
    assert.equal(r2.details.result.dropped, 3);
    assert.match(r2.details.result.status, /picked up/);
    assert.ok(w2.log.includes('TOSS 3 stick'));
});

test('drop_item to: a player with no route to them gives up at once, not after a minute', async () => {
    const ada = { username: 'Ada', entity: { position: new Vec3(6.5, -55, 0.5) } };
    const w = makeWorld([], { stick: 3 }, { players: { Ada: ada } });
    let tries = 0;
    w.b.pathfinder.goto = async () => {
        tries++;
        throw new Error('No path to the goal!');
    };
    const started = Date.now();
    const r = await w.run('drop_item', { item: 'stick', count: 3, to: 'Ada' });
    assert.equal(failureCode(r), 'no_path');
    assert.match(r.details.error, /No path/);
    assert.ok(Date.now() - started < 5000 && tries <= 2, `tries ${tries}`);
    assert.equal(w.counts.stick, 3, 'nothing dropped');
});

test('craft shortfall names the plain material and its stand-ins when you have none of any', async () => {
    const w = makeWorld([], { stick: 2, crafting_table: 1 });
    const r = await w.run('craft', { item: 'stone_pickaxe', count: 1 });
    assert.equal(failureCode(r), 'missing_item');
    assert.match(
        r.content[0].text,
        /3 cobblestone \(or (cobbled_deepslate, blackstone|blackstone, cobbled_deepslate)\) \(you have 0\), 2 stick \(you have 2\)/,
    );
});

test('craft shortfall for sticks with nothing points at planks, not the lone bamboo recipe', async () => {
    const w = makeWorld([], {});
    const r = await w.run('craft', { item: 'stick', count: 4 });
    assert.equal(failureCode(r), 'missing_item');
    assert.match(r.content[0].text, /2 planks of one wood type, e\.g\. oak_planks/);
    assert.doesNotMatch(r.content[0].text, /bamboo \(/);
});

test('craft boxed in a shaft puts the crafting table above your head and takes it back', async () => {
    const walls = [];
    for (let x = -2; x <= 2; x++)
        for (let z = -2; z <= 2; z++) for (let y = -60; y <= -58; y++) if (x || z) walls.push([x, y, z, 'stone']);
    const w = makeWorld(walls, { oak_planks: 3, stick: 2, crafting_table: 1 });
    const r = await w.run('craft', { item: 'wooden_pickaxe', count: 1 });
    assert.equal(r.isError, undefined, JSON.stringify(r.details).slice(0, 400));
    assert.ok(
        w.log.includes('PLACE crafting_table 0,-58,0') || w.log.some(l => /PLACE crafting_table.*0,-58,0/.test(l)),
        w.log.join('|'),
    );
    assert.equal(w.counts.wooden_pickaxe, 1);
    assert.equal(w.counts.crafting_table, 1);
});

test('gathering stone without a pickaxe says what the cheapest pickaxe takes against what you carry', async () => {
    const w = makeWorld([[2, -60, 0, 'stone']], { oak_planks: 8 });
    const out = await w.run('gather', { block: 'stone', count: 2 });
    assert.equal(failureCode(out), 'missing_item');
    assert.match(out.details.error, /One wooden_pickaxe takes 3 oak_planks \(you have 8\) \+ 2 stick \(you have 0\)/);
});
