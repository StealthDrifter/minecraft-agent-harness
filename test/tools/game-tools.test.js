import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import * as survival from '../../src/skills/survival.js';
import {
    createGameTools,
    createActionRunner,
    createObservation,
    installSkillCompatibility,
    failureCode,
    LATE_MUTATION_REFUSED,
} from '../../src/tools/game-tools.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const vector = (x = 0, y = 64, z = 0) => ({
    x,
    y,
    z,
    offset(dx, dy, dz) {
        return vector(x + dx, y + dy, z + dz);
    },
    distanceTo(p) {
        return Math.hypot(x - p.x, y - p.y, z - p.z);
    },
});
function bot() {
    const calls = [];
    return {
        calls,
        username: 'Test',
        game: { gameMode: 'survival' },
        entity: { id: 0, position: vector(), yaw: 0, pitch: 0 },
        entities: {},
        health: 20,
        food: 20,
        inventory: { items: () => [], slots: new Array(46).fill(null) },
        pathfinder: {
            setMovements: m => calls.push(['movements', m]),
            setGoal: () => calls.push('goalStop'),
            stop: () => calls.push('pathStop'),
        },
        pvp: { stop: () => calls.push('pvpStop') },
        collectBlock: { cancelTask: () => calls.push('collectStop') },
        clearControlStates: () => calls.push('clear'),
        stopDigging: () => calls.push('digStop'),
        deactivateItem: () => calls.push('itemStop'),
        quit: reason => calls.push(['quit', reason]),
        dig: () => calls.push('dig'),
        chat: text => calls.push(['chat', text]),
    };
}
function setup(extra = {}) {
    const b = bot();
    const tools = createGameTools({
        bot: b,
        observe: async () => ({ state: { visible: true }, frame: null }),
        optionalTools: ['move', 'look'],
        ...extra,
    });
    return {
        b,
        tools,
        run: (name, args = {}, signal) => tools.find(t => t.name === name).execute('call-id', args, signal),
    };
}

test('native schemas are typed, closed, unique and do not expose commands/paths/actors', () => {
    const { tools } = setup();
    assert.equal(new Set(tools.map(t => t.name)).size, tools.length);
    assert.ok(tools.length >= 25);
    for (const t of tools) {
        assert.equal(t.parameters.type, 'object');
        assert.equal(t.parameters.additionalProperties, false);
        for (const key of ['actor', 'sender', 'command', 'path', 'code']) assert.ok(!(key in t.parameters.properties));
        assert.ok(!t.name.startsWith('!'));
    }
});

test('disabled-only compatibility refuses a real modes manager and bounds logs', () => {
    const b = bot();
    installSkillCompatibility(b);
    b.modes.pause('self_defense');
    b.modes.unpause('self_defense');
    assert.equal(b.modes.isOn('cheat'), false);
    assert.equal(b.modes.isOn('self_defense'), false);
    b.output = 'x'.repeat(15000);
    assert.equal(b.output.length, 12000);
    const movement = { canDig: true, allow1by1towers: true, scafoldingBlocks: [1] };
    b.pathfinder.setMovements(movement);
    assert.equal(movement.canDig, true);
    assert.deepEqual(movement.scafoldingBlocks, [1]);
    assert.equal(installSkillCompatibility(b), b);
    assert.throws(() => installSkillCompatibility({ modes: {} }), /existing modes/);
    assert.equal(b.armorManager, undefined);
});

test('tool arguments reject extra keys, NaN, unsafe counts and non-survival actions', async () => {
    let invoked = 0;
    const { b, run } = setup({
        skills: {
            equip: async () => {
                invoked++;
                return true;
            },
        },
    });
    assert.equal((await run('equip', { item: 'stone', actor: 'Other' })).isError, true);
    assert.equal((await run('go_to', { x: NaN, y: 64, z: 0 })).isError, true);
    assert.equal((await run('gather', { block: 'stone', count: 1000 })).isError, true);
    b.game.gameMode = 'creative';
    assert.equal((await run('equip', { item: 'stone' })).isError, true);
    assert.equal(invoked, 0);
});

test('native dispatch calls functions, includes log, surfaces false and thrown failures', async () => {
    const seen = [];
    const { run } = setup({
        skills: {
            equip: async (b, value) => {
                seen.push(value);
                b.output += 'Equipped';
                return true;
            },
            consume: async b => {
                b.output += 'No food';
                return false;
            },
            look: async () => {
                throw new Error('Not spawned');
            },
        },
    });
    assert.equal((await run('equip', { item: 'stone' })).details.log, 'Equipped');
    assert.deepEqual(seen, ['stone']);
    assert.match((await run('eat', { item: 'apple' })).details.error, /No food/);
    assert.match((await run('look', { yaw: 0, pitch: 0 })).details.error, /Not spawned/);
});

test('body work serializes while mailbox tools do not wait for it', async () => {
    let release;
    const gate = new Promise(resolve => {
        release = resolve;
    });
    const order = [];
    const { run } = setup({
        mailbox: { summary: () => 'one DM' },
        skills: {
            equip: async () => {
                order.push('start');
                await gate;
                order.push('finish');
                return true;
            },
        },
    });
    const first = run('equip', { item: 'stone' });
    const second = run('equip', { item: 'dirt' });
    await delay(5);
    assert.deepEqual(order, ['start']);
    assert.equal((await run('message_status')).details, 'one DM');
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ['start', 'finish', 'start', 'finish']);
});

test('abort stops all controllers, guards resumed mutation and preserves body lock', async () => {
    const b = installSkillCompatibility(bot());
    const runner = createActionRunner(b, { settleTimeoutMs: 100 });
    const controller = new AbortController();
    const order = [];
    let staleError;
    const first = runner.run(
        'slow',
        async ({ bot: active }) => {
            order.push('start');
            await delay(30);
            try {
                active.dig();
            } catch (error) {
                staleError = error;
            }
            order.push('finish');
        },
        { signal: controller.signal },
    );
    await delay(5);
    controller.abort();
    const cancelled = assert.rejects(first, /cancelled/);
    const second = runner.run('next', async () => {
        order.push('next');
    });
    await delay(5);
    assert.deepEqual(order, ['start']);
    await cancelled;
    await second;
    assert.deepEqual(order, ['start', 'finish', 'next']);
    assert.ok(staleError);
    assert.ok(!b.calls.includes('dig'));
    for (const stop of ['goalStop', 'pathStop', 'pvpStop', 'collectStop', 'digStop', 'itemStop', 'clear'])
        assert.ok(b.calls.includes(stop));
});

test('deadline on uncooperative action disconnects and permanently blocks bodies', async () => {
    const b = installSkillCompatibility(bot());
    let fatal;
    const runner = createActionRunner(b, {
        defaultTimeoutMs: 10,
        settleTimeoutMs: 10,
        onFatal: e => {
            fatal = e;
        },
    });
    await assert.rejects(
        runner.run('stuck', () => new Promise(() => {})),
        /deadline/,
    );
    await delay(25);
    assert.equal(runner.status.blocked, true);
    assert.match(fatal.message, /reconnect required/);
    assert.ok(b.calls.some(c => Array.isArray(c) && c[0] === 'quit'));
    await assert.rejects(
        runner.run('later', () => {}),
        /reconnect required/,
    );
});

test('already aborted or timed-out queued work never runs and does not stop current body', async () => {
    const b = installSkillCompatibility(bot());
    const runner = createActionRunner(b);
    const controller = new AbortController();
    controller.abort();
    let invoked = false;
    await assert.rejects(
        runner.run(
            'none',
            () => {
                invoked = true;
            },
            { signal: controller.signal },
        ),
        /cancelled/,
    );
    assert.equal(invoked, false);
    assert.deepEqual(b.calls, []);
    let release;
    const first = runner.run(
        'first',
        () =>
            new Promise(r => {
                release = r;
            }),
    );
    await delay(2);
    const second = runner.run(
        'expired',
        () => {
            invoked = true;
        },
        { timeoutMs: 5 },
    );
    await assert.rejects(second, /deadline/);
    assert.deepEqual(b.calls, []);
    release();
    await first;
    await delay(2);
    assert.equal(invoked, false);
});

test('explicit stop cancels queued bodies as well as active action', async () => {
    const b = installSkillCompatibility(bot());
    const runner = createActionRunner(b);
    const first = runner.run('first', async () => delay(15));
    let invoked = false;
    const second = runner.run('second', () => {
        invoked = true;
    });
    await delay(2);
    await runner.stop();
    await assert.rejects(first, /Stopped/);
    await assert.rejects(second, /Queued action cancelled/);
    assert.equal(invoked, false);
});

test('LOS observations remove hidden blocks/entities, return fresh images and never DM text', async () => {
    const b = bot();
    b.entities = {
        1: { id: 1, name: 'zombie', position: vector(1), visible: true },
        2: { id: 2, name: 'cow', position: vector(2), visible: false },
    };
    const blocks = [
        { name: 'stone', position: vector(), visible: true },
        { name: 'diamond_ore', position: vector(), visible: false },
    ];
    let captures = 0;
    const observe = createObservation({
        bot: b,
        perception: { isBlockVisible: (_, v) => v.visible, isEntityVisible: (_, v) => v.visible },
        world: { getNearestBlocks: () => blocks },
        captureFrame: async () => ({ data: `frame-${++captures}`, mimeType: 'image/png', limitations: 'approximate' }),
        mailbox: {
            summary: () => 'DMs: 1',
            recentChat: () => ({ messages: [{ text: 'public' }] }),
            readDMs: () => {
                throw new Error('Must not read DM bodies');
            },
        },
    });
    const a = await observe();
    const c = await observe();
    assert.equal(a.frame.data, 'frame-1');
    assert.equal(c.frame.data, 'frame-2');
    assert.deepEqual(
        a.state.blocks.map(b => b.name),
        ['stone'],
    );
    assert.deepEqual(
        a.state.entities.map(e => e.name),
        ['zombie'],
    );
    assert.ok(!JSON.stringify(a.state).includes('frame-1'));
    assert.equal(a.state.messaging, 'DMs: 1');
    await observe({ image: false });
    assert.equal(captures, 2);
});

test('observations say where the world spawn is once the server has sent it', async () => {
    const make = spawnPoint => {
        const b = bot();
        b.entities = {};
        b.spawnPoint = spawnPoint;
        return createObservation({
            bot: b,
            perception: { isBlockVisible: () => true, isEntityVisible: () => true },
            world: { getNearestBlocks: () => [] },
        });
    };
    const sent = await make({ x: 12.5, y: 70, z: -3.2 })({ image: false });
    assert.deepEqual(sent.state.worldSpawn, { x: 12, y: 70, z: -4 });
    const notYet = await make({ x: 0, y: 0, z: 0 })({ image: false });
    assert.equal('worldSpawn' in notYet.state, false);
});

test('observe_world with a block says what it searched, so an empty list is not read as none anywhere', async () => {
    const { run } = setup({
        observe: async () => ({ state: { position: { x: -15.5, y: 79, z: -19.5 }, blocks: [] }, frame: null }),
    });
    const out = await run('observe_world', { block: 'oak_log', range: 20 });
    assert.match(
        JSON.stringify(out.details),
        /oak_log in line of sight from where you stand \(-15,79,-19\), within 20 blocks of you; blocks hidden behind leaves, trees or terrain are not listed/,
    );
    const plain = await run('observe_world', {});
    assert.doesNotMatch(JSON.stringify(plain.details), /searched/);
});
test('Pi image output is native image content; camera failure is explicit not stale', async () => {
    const { run } = setup({
        observe: async () => ({ state: { camera: 'fresh' }, frame: { data: 'YWJj', mimeType: 'image/png' } }),
    });
    const response = await run('observe_world');
    assert.deepEqual(response.content[1], { type: 'image', data: 'YWJj', mimeType: 'image/png' });
    const observe = createObservation({
        bot: bot(),
        perception: { isBlockVisible: () => false, isEntityVisible: () => false },
        world: { getNearestBlocks: () => [] },
        captureFrame: async () => {
            throw new Error('offline');
        },
    });
    const output = await observe();
    assert.equal(output.frame, undefined);
    assert.equal(output.state.imageError, 'offline');
});

test('mailbox fixed actor, registered-recipient restriction, paging and public speech guards', async () => {
    const sent = [];
    const { b, run } = setup({
        peers: ['Peer'],
        mailbox: {
            sendDM: (...args) => {
                sent.push(args);
                return 42;
            },
            readDMs: (...args) => args,
            readChat: (...args) => args,
        },
    });
    assert.equal((await run('send_dm', { to: 'Peer', text: 'private' })).details.id, 42);
    assert.deepEqual(sent, [['Peer', 'private']]);
    assert.equal((await run('send_dm', { to: 'Human', text: 'hi' })).isError, true);
    assert.equal((await run('send_dm', { to: 'Peer', text: 'hi', actor: 'Peer' })).isError, true);
    assert.deepEqual((await run('read_chat')).details, [-2, 20]);
    assert.deepEqual((await run('read_dms', { peer: 'Peer', after: 41, limit: 5 })).details, ['Peer', 41, 5]);
    for (const text of ['/op Test', ' /tp 1 2 3', 'hello\n/op me', '!goTo(1,2,3)', '  '])
        assert.equal((await run('post_chat', { text })).isError, true);
    assert.equal((await run('post_chat', { text: 'Hello crew.' })).details.posted, true);
    assert.deepEqual(b.calls, [['chat', 'Hello crew.']]);
});

test('craft uses ordinary recipes with reachable table, no armor plugin or automatic construction', async () => {
    const b = bot();
    b.registry = { itemsByName: { stick: { id: 1 } } };
    b.recipesFor = (...args) => {
        b.calls.push(['recipes', ...args]);
        return [{ result: { id: 1 } }];
    };
    const made = [];
    b.inventory.items = () => made;
    b.craft = (...args) => {
        b.calls.push(['craft', ...args]);
        made.push({ name: 'stick', count: 1, type: 1 });
    };
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => [] },
        perception: { isBlockVisible: () => false },
    });
    const output = await run('craft', { item: 'stick', count: 2 });
    assert.equal(output.isError, undefined);
    assert.ok(b.calls.some(c => Array.isArray(c) && c[0] === 'craft' && c[2] === 1 && c[3] === null));
    assert.equal(b.armorManager, undefined);
});

test('plan callback is host-bound and cannot take paths or rewrite entries', async () => {
    const { run } = setup({ plan: { read: a => a, append: text => ({ appended: text }) } });
    assert.deepEqual((await run('read_plan', { query: 'arch' })).details, { query: 'arch', before: 0 });
    assert.deepEqual((await run('append_plan', { text: 'A proposal' })).details, { appended: 'A proposal' });
    assert.equal((await run('read_plan', { path: '/etc/passwd' })).isError, true);
});

test('physics-tick listeners (the pathfinder) may dig during an action, not after it', async () => {
    const { EventEmitter } = await import('node:events');
    const b = Object.assign(new EventEmitter(), installSkillCompatibility(bot()));
    const packets = [];
    b._client = { write: (name, data) => packets.push({ name, ...data }) };
    let refused = 0,
        digging = false;
    // Registered and ticked from outside any action, like mineflayer's physics loop and the pathfinder.
    b.on('physicsTick', () => {
        if (!digging) return;
        try {
            b._client.write('block_dig', { status: 0, location: vector(1) });
        } catch {
            refused++;
        }
    });
    const physics = setInterval(() => b.emit('physicsTick'), 2);
    try {
        const runner = createActionRunner(b, { settleTimeoutMs: 100 });
        await runner.run('walk', async () => {
            digging = true;
            await delay(20);
            digging = false;
        });
        assert.ok(packets.filter(p => p.name === 'block_dig').length >= 2, JSON.stringify(packets.length));
        assert.equal(refused, 0, 'ticks during the action act for it');
        const before = packets.length;
        digging = true;
        await delay(10);
        digging = false;
        assert.ok(refused >= 1, 'ticks after the action are refused');
        assert.equal(packets.length, before);
    } finally {
        clearInterval(physics);
    }
});

test('async controller cleanup completes before next body starts', async () => {
    const b = installSkillCompatibility(bot());
    let cleanupDone = false;
    b.pvp.stop = async () => {
        await delay(20);
        cleanupDone = true;
    };
    const runner = createActionRunner(b, { settleTimeoutMs: 100 });
    const first = runner.run('first', () => 1);
    const second = runner.run('second', () => {
        assert.equal(cleanupDone, true);
    });
    await Promise.all([first, second]);
});

test('cleanup failure or hang fails the action and poisons runner', async () => {
    for (const stop of [
        () => {
            throw new Error('broken stop');
        },
        () => new Promise(() => {}),
    ]) {
        const b = installSkillCompatibility(bot());
        b.pvp.stop = stop;
        const runner = createActionRunner(b, { settleTimeoutMs: 10 });
        await assert.rejects(
            runner.run('first', () => true),
            /reconnect required/,
        );
        assert.equal(runner.status.blocked, true);
    }
});

test('late container mutation is guarded after cancellation, but closing remains allowed', async () => {
    const b = installSkillCompatibility(bot());
    const calls = [];
    b.openFurnace = async () => ({ putInput: () => calls.push('input'), close: () => calls.push('close') });
    const runner = createActionRunner(b, { settleTimeoutMs: 100 });
    const abort = new AbortController();
    const work = runner.run(
        'furnace',
        async ({ bot: active }) => {
            const f = await active.openFurnace({});
            await delay(20);
            try {
                f.putInput();
            } finally {
                f.close();
            }
        },
        { signal: abort.signal },
    );
    await delay(3);
    abort.abort();
    await assert.rejects(work, /cancelled/);
    await delay(30);
    assert.deepEqual(calls, ['close']);
});

test('gather walks to a block it can see, skips failing ones (remembered across calls) and reports real inventory delta', async () => {
    const { createRequire } = await import('node:module');
    const b = bot();
    let held = [];
    const dug = [];
    b.registry = createRequire(import.meta.url)('minecraft-data')('1.21.6');
    b.inventory.items = () => held;
    const blocked = {
        name: 'oak_log',
        position: new Vec3(1, 64, 0),
        diggable: true,
        visible: false,
        canHarvest: () => true,
    };
    const open = {
        name: 'oak_log',
        position: new Vec3(2, 64, 0),
        diggable: true,
        visible: true,
        canHarvest: () => true,
    };
    const live = new Map([
        [1, blocked],
        [2, open],
    ]);
    b.blockAt = p => live.get(p.x) ?? { name: 'air', position: p };
    b.entity.position = new Vec3(0, 64, 0);
    b.pathfinder.goto = async goal => {
        assert.equal(goal.constructor.name, 'GoalLookAtBlock');
    };
    b.dig = async block => {
        dug.push(block.position.x);
        live.delete(block.position.x);
        held = [{ name: 'oak_log', count: dug.length }];
    };
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => [...live.values()] },
        perception: { isBlockVisible: (_, x) => x.visible },
    });
    const output = await run('gather', { block: 'oak_log', count: 3 });
    assert.equal(output.details.result.mined, 1);
    assert.deepEqual(dug, [2]);
    assert.deepEqual(output.details.result.inventoryDelta, { oak_log: 1 });
    assert.equal(output.details.result.skipped[0].code, 'not_visible_or_range');
    const again = await run('gather', { block: 'oak_log', count: 1 });
    assert.equal(again.isError, true);
    assert.equal(failureCode(again), 'not_found');
    assert.deepEqual(dug, [2]);
});

test('gather tries a block that failed only once per call, even after moving away from it', async () => {
    const { createRequire } = await import('node:module');
    const b = bot();
    b.registry = createRequire(import.meta.url)('minecraft-data')('1.21.6');
    b.inventory.items = () => [];
    const log = x => ({ name: 'oak_log', position: new Vec3(x, 70, 0), diggable: true, canHarvest: () => true });
    const stuck = [log(1), log(2)];
    b.blockAt = p => stuck.find(s => s.position.equals(p)) ?? { name: 'air', position: p };
    b.entity.position = new Vec3(0, 64, 0);
    const tries = [];
    b.pathfinder.goto = async goal => {
        tries.push(goal.x);
        // Going after the next log leaves the bot far from where the last one failed, as walking
        // around a tree or climbing a scaffold does.
        b.entity.position = b.entity.position.offset(10, 0, 0);
    };
    b.dig = async () => assert.fail('neither log was ever in reach');
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => stuck },
        perception: { isBlockVisible: () => false },
    });
    const out = await run('gather', { block: 'oak_log', count: 3 });
    assert.equal(out.isError, true);
    assert.deepEqual(tries, [1, 2], 'each stuck log was walked to once');
    assert.match(out.details.error, /Tried 2 block\(s\)/);
});
test('gather takes the next block nearest to where it started, so it does not drift away tree by tree', async () => {
    const { createRequire } = await import('node:module');
    const b = bot();
    let held = [];
    const dug = [];
    b.registry = createRequire(import.meta.url)('minecraft-data')('1.21.6');
    b.inventory.items = () => held;
    b.entity.position = new Vec3(0, 64, 0);
    const log = x => ({ name: 'oak_log', position: new Vec3(x, 64, 0), diggable: true, canHarvest: () => true });
    const live = new Map([3, -5, 8].map(x => [x, log(x)]));
    b.blockAt = p => (p.y === 64 && p.z === 0 && live.get(p.x)) || { name: 'air', position: p };
    b.pathfinder.goto = async goal => {
        if (goal.pos) b.entity.position = new Vec3(goal.pos.x + 0.5, 64, 1.5);
    };
    b.dig = async block => {
        dug.push(block.position.x);
        live.delete(block.position.x);
        // Mining a tree leaves you where the tree stood.
        b.entity.position = new Vec3(block.position.x + 0.5, 64, 1.5);
        held = [{ name: 'oak_log', count: dug.length }];
    };
    const me = () => b.entity.position;
    const { run } = setup({
        bot: b,
        world: {
            getNearestBlocks: () =>
                [...live.values()].sort((p, q) => p.position.distanceTo(me()) - q.position.distanceTo(me())),
        },
        perception: { isBlockVisible: () => true },
    });
    const out = await run('gather', { block: 'oak_log', count: 2 });
    assert.ok(!out.isError, out.content[0].text);
    // From the log at 3 the one at 8 is nearer, but -5 is nearer to where the gather began.
    assert.deepEqual(dug, [3, -5]);
});
test('gather fells one tree at a time: the rest of the trunk before the next tree', async () => {
    const { createRequire } = await import('node:module');
    const b = bot();
    let held = [];
    const dug = [];
    b.registry = createRequire(import.meta.url)('minecraft-data')('1.21.6');
    b.inventory.items = () => held;
    const log = (x, y, z) => ({ name: 'oak_log', position: new Vec3(x, y, z), diggable: true, canHarvest: () => true });
    const key = p => `${p.x},${p.y},${p.z}`;
    // Tree A: trunk at 3,64..66,0. Tree B: trunk at 2,64,4 (nearer than A's upper logs).
    const live = new Map([log(3, 64, 0), log(3, 65, 0), log(3, 66, 0), log(2, 64, 4)].map(l => [key(l.position), l]));
    b.blockAt = p => live.get(key(p)) ?? { name: 'air', position: p };
    b.entity.position = new Vec3(0, 64, 0);
    b.pathfinder.goto = async () => {};
    b.dig = async block => {
        dug.push(key(block.position));
        live.delete(key(block.position));
        held = [{ name: 'oak_log', count: dug.length }];
    };
    const near = ['3,64,0', '2,64,4', '3,65,0', '3,66,0'];
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => near.map(k => live.get(k)).filter(Boolean) },
        perception: { isBlockVisible: () => true },
    });
    const output = await run('gather', { block: 'oak_log', count: 4 });
    assert.equal(output.details.result.mined, 4, JSON.stringify(output.details).slice(0, 300));
    assert.deepEqual(dug, ['3,64,0', '3,65,0', '3,66,0', '2,64,4']);
});

test('gather takes the stone beside you before the stone under your feet, so it does not dig a shaft', async () => {
    const { createRequire } = await import('node:module');
    const b = bot();
    const pick = { name: 'wooden_pickaxe', count: 1 };
    let held = [pick];
    const dug = [];
    b.registry = createRequire(import.meta.url)('minecraft-data')('1.21.6');
    b.inventory.items = () => held;
    const stone = (x, y, z) => ({ name: 'stone', position: new Vec3(x, y, z), diggable: true, canHarvest: () => true });
    const key = p => `${p.x},${p.y},${p.z}`;
    // Standing on stone at 0,63,0; more stone beside you at 1,64,0 and 1,63,0.
    const live = new Map([stone(0, 63, 0), stone(1, 64, 0), stone(1, 63, 0)].map(l => [key(l.position), l]));
    b.blockAt = p => live.get(key(p)) ?? { name: 'air', position: p };
    b.entity.position = new Vec3(0.5, 64, 0.5);
    b.pathfinder.goto = async () => {};
    b.dig = async block => {
        dug.push(key(block.position));
        live.delete(key(block.position));
        held = [pick, { name: 'cobblestone', count: dug.length }];
    };
    const order = ['0,63,0', '1,64,0', '1,63,0'];
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => order.map(k => live.get(k)).filter(Boolean) },
        perception: { isBlockVisible: () => true },
    });
    const output = await run('gather', { block: 'stone', count: 3 });
    assert.equal(output.details.result.mined, 3, JSON.stringify(output.details).slice(0, 300));
    assert.deepEqual(dug, ['1,64,0', '1,63,0', '0,63,0'], 'the block underfoot comes last, when nothing else is left');
});

test('gather with nothing around reports not_found and the nearest far block', async () => {
    const b = bot();
    b.entity.position = new Vec3(0, 64, 0);
    const far = { name: 'oak_log', position: new Vec3(100, 64, 0) };
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: (_b, _t, range) => (range > 64 ? [far] : []) },
        perception: { isBlockVisible: () => true },
    });
    const out = await run('gather', { block: 'oak_log', count: 2 });
    assert.equal(out.isError, true);
    assert.equal(failureCode(out), 'not_found');
    assert.match(out.details.error, /100,64,0 \(100 blocks away\)/);
});

test('gather near walks to the spot first and only mines blocks around it', async () => {
    const { createRequire } = await import('node:module');
    const b = bot();
    let held = [];
    const dug = [],
        walks = [];
    b.registry = createRequire(import.meta.url)('minecraft-data')('1.21.6');
    b.inventory.items = () => held;
    b.entity.position = new Vec3(0, 64, 0);
    const log = x => ({ name: 'oak_log', position: new Vec3(x, 64, 0), diggable: true, canHarvest: () => true });
    const live = new Map([
        [3, log(3)],
        [100, log(100)],
        [102, log(102)],
    ]);
    b.blockAt = p => live.get(p.x) ?? { name: 'air', position: p };
    b.pathfinder.goto = async () => {};
    b.dig = async block => {
        dug.push(block.position.x);
        live.delete(block.position.x);
        held = [{ name: 'oak_log', count: dug.length }];
    };
    const me = () => b.entity.position;
    const { run } = setup({
        bot: b,
        skills: {
            goToPosition: async (_b, x, y, z, r) => {
                walks.push([x, y, z, r]);
                b.entity.position = new Vec3(x - 3, y, z);
                return true;
            },
        },
        world: {
            getNearestBlocks: () =>
                [...live.values()].sort((p, q) => p.position.distanceTo(me()) - q.position.distanceTo(me())),
        },
        perception: { isBlockVisible: (_, x) => x.position.distanceTo(me()) < 6 },
    });
    const out = await run('gather', { block: 'oak_log', count: 5, near: { x: 101, y: 64, z: 0 } });
    assert.ok(!out.isError, out.content[0].text);
    assert.deepEqual(walks, [[101, 64, 0, 8]]);
    assert.deepEqual(
        dug.sort((p, q) => p - q),
        [100, 102],
    );
    assert.ok(live.has(3));
});

test('gather near walks to other spots in the area when nothing is in view from where it stands', async () => {
    const { createRequire } = await import('node:module');
    const b = bot();
    let held = [];
    const dug = [],
        lookouts = [];
    b.registry = createRequire(import.meta.url)('minecraft-data')('1.21.6');
    b.inventory.items = () => held;
    b.entity.position = new Vec3(0, 64, 0);
    const live = new Map([
        ['11,3', { name: 'oak_log', position: new Vec3(11, 64, 3), diggable: true, canHarvest: () => true }],
    ]);
    b.blockAt = p => live.get(`${p.x},${p.z}`) ?? { name: 'air', position: p };
    b.pathfinder.goto = async goal => {
        if (goal.constructor.name !== 'GoalNearXZ') return;
        lookouts.push([goal.x, goal.z]);
        b.entity.position = new Vec3(goal.x, 64, goal.z);
    };
    b.dig = async block => {
        dug.push(`${block.position.x},${block.position.z}`);
        live.delete(`${block.position.x},${block.position.z}`);
        held = [{ name: 'oak_log', count: dug.length }];
    };
    const me = () => b.entity.position;
    const near = p => p.position.distanceTo(me()) < 6;
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => [...live.values()].filter(near) },
        perception: { isBlockVisible: (_, x) => near(x) },
    });
    const out = await run('gather', { block: 'oak_log', count: 1, near: { x: 0, y: 64, z: 0, radius: 20 } });
    assert.ok(!out.isError, out.content[0].text);
    assert.deepEqual(dug, ['11,3']);
    assert.deepEqual(lookouts, [[12, 0]], 'walked to a lookout in the area, not beyond it');
    assert.deepEqual(out.details.result.walkedToLookFrom, [{ x: 12, z: 0 }]);
});
test('gather near with nothing there says so and names the spot', async () => {
    const b = bot();
    b.entity.position = new Vec3(0, 64, 0);
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => [{ name: 'oak_log', position: new Vec3(-30, 64, 0) }] },
        perception: { isBlockVisible: () => true },
    });
    const out = await run('gather', { block: 'oak_log', count: 1, near: { x: 10, y: 64, z: 0 } });
    assert.equal(failureCode(out), 'not_found');
    assert.match(out.details.error, /within 24 blocks of 10,64,0/);
    assert.match(out.details.error, /-30,64,0/);
    assert.equal(failureCode(await run('gather', { block: 'oak_log', count: 1, near: { x: 10, z: 0 } })), 'validation');
    // A wider radius takes in the far log; the message names the radius asked for.
    const wide = await run('gather', { block: 'oak_log', count: 1, near: { x: 10, y: 64, z: 0, radius: 6 } });
    assert.match(wide.details.error, /within 6 blocks of 10,64,0/);
    assert.equal(
        failureCode(await run('gather', { block: 'oak_log', count: 1, near: { x: 10, y: 64, z: 0, radius: 90 } })),
        'validation',
    );
});

test('gather stops with missing_item when the tool cannot harvest', async () => {
    const { createRequire } = await import('node:module');
    const b = bot();
    b.registry = createRequire(import.meta.url)('minecraft-data')('1.21.6');
    b.entity.position = new Vec3(0, 64, 0);
    const stone = { name: 'stone', position: new Vec3(1, 64, 0), diggable: true, canHarvest: () => false };
    b.blockAt = () => stone;
    b.pathfinder.goto = async () => {};
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => [stone] },
        perception: { isBlockVisible: () => true },
    });
    const out = await run('gather', { block: 'cobblestone', count: 2 });
    assert.equal(failureCode(out), 'missing_item');
    assert.match(out.details.error, /only drops anything when mined with wooden_pickaxe or stone_pickaxe/);
});

test('craft count means items, not recipe repetitions', async () => {
    const b = bot();
    b.registry = { itemsByName: { oak_planks: { id: 7 } }, items: {} };
    b.recipesFor = () => [{ result: { id: 7, count: 4 } }];
    let crafts = 0;
    const made = [];
    b.inventory.items = () => made;
    b.craft = () => {
        crafts++;
        made.push({ name: 'oak_planks', count: 4, type: 7 });
    };
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => [] },
        perception: { isBlockVisible: () => false },
    });
    const out = await run('craft', { item: 'oak_planks', count: 8 });
    assert.equal(crafts, 2);
    assert.equal(out.details.result.crafted, 8);
    b.recipesFor = (_id, _m, _n, table) => (table === true ? [{ result: { id: 7, count: 1 } }] : []);
    const needTable = await run('craft', { item: 'oak_planks', count: 1 });
    assert.equal(failureCode(needTable), 'missing_support');
    assert.match(needTable.details.error, /crafting table/);
});

test('combat uses direct attack only, with LOS and ordinary reach', async () => {
    const b = bot();
    b.entities = {
        1: { id: 1, position: vector(1), visible: true },
        // Out of sight and beyond melee range (within 4 blocks a fight may start without a sight line).
        2: { id: 2, position: vector(6), visible: false },
    };
    const hits = [];
    b.attack = entity => {
        hits.push(entity.id);
        if (hits.length >= 2) delete b.entities[1];
    };
    b.lookAt = async () => {};
    b.pvp.attack = () => {
        throw new Error('Must not start pvp background loop');
    };
    const { run } = setup({
        bot: b,
        perception: {
            isEntityVisible: (_b, e, range) => Boolean(e?.visible && e.position.distanceTo(b.entity.position) <= range),
        },
    });
    assert.equal((await run('attack', { id: 2 })).isError, true);
    assert.equal((await run('attack', { id: 1, swings: 1 })).details.result.swings, 1);
    const fight = (await run('attack', { id: 1 })).details.result;
    assert.equal(fight.stoppedBecause, 'killed');
    assert.equal(fight.swings, 1);
    assert.deepEqual(hits, [1, 1]);
});

test('attack hits a player only when the call names that player', async () => {
    const b = bot();
    b.entities = { 51: { id: 51, type: 'player', username: 'Tester', position: vector(1), visible: true } };
    const hits = [];
    b.attack = entity => {
        hits.push(entity.id);
        delete b.entities[51];
    };
    b.lookAt = async () => {};
    const { run } = setup({ bot: b, perception: { isEntityVisible: (_b, e) => Boolean(e?.visible) } });
    const wrong = await run('attack', { id: 51, swings: 1 });
    assert.equal(failureCode(wrong), 'validation');
    assert.match(wrong.details.error, /player Tester, not a mob.*player="Tester"/);
    assert.equal(failureCode(await run('attack', { id: 51, swings: 1, player: 'Steve' })), 'validation');
    assert.deepEqual(hits, []);
    assert.equal((await run('attack', { id: 51, swings: 1, player: 'tester' })).details.result.target, 'Tester');
    assert.deepEqual(hits, [51]);
});

test('attack hands back at low health without fleeing, and stops when something else hits', async () => {
    const b = bot();
    b.entities = { 1: { id: 1, position: vector(1), visible: true } };
    b.attack = () => {};
    b.lookAt = async () => {};
    const controls = [];
    b.setControlState = (k, v) => controls.push(`${k}:${v}`);
    const { run } = setup({
        bot: b,
        perception: {
            isEntityVisible: (_b, e, range) => Boolean(e?.visible && e.position.distanceTo(b.entity.position) <= range),
        },
    });
    b.health = 3;
    const low = await run('attack', { id: 1, swings: 2 });
    assert.equal(low.isError, true);
    assert.match(low.details.error, /no fight was started/);
    const on = (await run('attack', { id: 1, swings: 2, stop_at_health: 0 })).details.result;
    assert.equal(on.stoppedBecause, 'swings');
    assert.equal(on.swings, 2);
    assert.ok(!controls.includes('back:true'));
    b.health = 20;
    const p = run('attack', { id: 1, seconds: 5 });
    await new Promise(r => setTimeout(r, 120));
    assert.equal(b.pi_attackTargetId, 1);
    b.pi_attackAlsoHitBy = new Set(['Zombie (entity id 7)']);
    b.pi_attackStop = 'hit_by_other: Steve (entity id 9)';
    const other = (await p).details.result;
    assert.equal(other.stoppedBecause, 'hit_by_other: Steve (entity id 9)');
    assert.deepEqual(other.alsoHitBy, ['Zombie (entity id 7)']);
    assert.equal(b.pi_attackTargetId, null);
    assert.equal(b.pi_attackAlsoHitBy, null);
});

test('furnace validates visible target and closes window when a transfer fails', async () => {
    const b = bot();
    let closed = 0;
    b.blockAt = () => ({ name: 'furnace', position: vector(), visible: true });
    b.inventory.items = () => [{ name: 'coal', count: 10, type: 1 }];
    b.openFurnace = async () => ({
        putFuel: async () => {
            throw new Error('transfer rejected');
        },
        close: () => {
            closed++;
        },
    });
    const { run } = setup({ bot: b, perception: { isBlockVisible: (_, b) => b.visible } });
    const response = await run('furnace', { x: 0, y: 64, z: 0, operation: 'fuel', item: 'coal', count: 1 });
    assert.equal(response.isError, true);
    assert.match(response.details.error, /transfer rejected/);
    assert.equal(closed, 1);
});

test('missing skill is explicit unavailable, never a successful no-op', async () => {
    const { run } = setup();
    assert.match(
        (await run('move', { controls: ['forward'], seconds: 1 })).details.error,
        /Capability unavailable: move/,
    );
});

async function nativeFixture() {
    const { EventEmitter } = await import('node:events');
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const { Vec3 } = require('vec3');
    const b = Object.assign(new EventEmitter(), bot());
    const packets = [];
    b._client = Object.assign(new EventEmitter(), { write: (name, data) => packets.push({ name, ...data }) });
    b.entity.position = new Vec3(0, 64, 0);
    b.registry = require('minecraft-data')('1.21.6');
    b.version = '1.21.6';
    b.supportFeature = feature => b.registry.supportFeature(feature);
    return { b, packets, require, Vec3 };
}

test('actual digging plugin: abort during raw look cannot start/finish digging or speculate block removal', async () => {
    for (const abort of [true, false]) {
        const { b, packets, require, Vec3 } = await nativeFixture();
        let releaseLook;
        let updates = 0;
        b.lookAt = () =>
            new Promise(resolve => {
                releaseLook = resolve;
            });
        b.swingArm = () => b._client.write('arm_animation', { hand: 0 });
        require('mineflayer/lib/plugins/digging.js')(b);
        b.digTime = () => 20;
        const block = { position: new Vec3(1, 64, 0) };
        b._updateBlockState = position => {
            updates++;
            b.emit(`blockUpdate:${position}`, block, { type: 0, position });
        };
        installSkillCompatibility(b);
        const runner = createActionRunner(b, { settleTimeoutMs: 200 });
        const controller = new AbortController();
        const pending = runner.run('real-dig', ({ bot: active }) => active.dig(block, true), {
            signal: controller.signal,
        });
        await new Promise(resolve => setImmediate(resolve));
        const rejected = abort ? assert.rejects(pending, /cancelled/) : null;
        if (abort) controller.abort();
        releaseLook();
        if (abort) await rejected;
        else await pending;
        await delay(40);
        assert.deepEqual(
            packets.filter(p => p.name === 'block_dig').map(p => p.status),
            abort ? [] : [0, 2],
        );
        assert.equal(updates, abort ? 0 : 1);
        assert.equal(runner.status.active, null);
        assert.equal(runner.status.blocked, false);
    }
});

test('actual genericPlace plugin: cancellation during its internal look blocks placement packet', async () => {
    for (const abort of [true, false]) {
        const { b, packets, require, Vec3 } = await nativeFixture();
        let releaseLook;
        b.lookAt = () =>
            new Promise(resolve => {
                releaseLook = resolve;
            });
        b.heldItem = { type: b.registry.itemsByName.cobblestone.id, count: 1 };
        require('mineflayer/lib/plugins/generic_place.js')(b);
        installSkillCompatibility(b);
        const runner = createActionRunner(b, { settleTimeoutMs: 200 });
        const controller = new AbortController();
        const pending = runner.run(
            'real-place',
            ({ bot: active }) => active._genericPlace({ position: new Vec3(1, 63, 0) }, new Vec3(0, 1, 0), {}),
            { signal: controller.signal },
        );
        await new Promise(resolve => setImmediate(resolve));
        const rejected = abort ? assert.rejects(pending, /cancelled/) : null;
        if (abort) controller.abort();
        releaseLook();
        if (abort) await rejected;
        else await pending;
        await delay(10);
        assert.equal(packets.filter(p => p.name === 'block_place').length, abort ? 0 : 1);
        assert.equal(runner.status.blocked, false);
    }
});

test('actual inventory plugin: deferred hotbar click abort prevents both packet and optimistic local inventory change', async () => {
    const { b, packets, require } = await nativeFixture();
    b.QUICK_BAR_START = 36;
    require('mineflayer/lib/plugins/inventory.js')(b, { hideErrors: true });
    const Item = require('prismarine-item')(b.registry);
    b.inventory.updateSlot(36, new Item(b.registry.itemsByName.stone.id, 1));
    b.lastDigTime = Date.now();
    installSkillCompatibility(b);
    const runner = createActionRunner(b, { settleTimeoutMs: 1000 });
    const controller = new AbortController();
    const pending = runner.run('real-click', ({ bot: active }) => active.clickWindow(36, 0, 0), {
        signal: controller.signal,
    });
    await delay(5);
    controller.abort();
    await assert.rejects(pending, /cancelled/);
    await delay(520);
    assert.equal(packets.filter(p => p.name === 'window_click').length, 0);
    assert.equal(b.inventory.slots[36]?.name, 'stone');
    assert.equal(b.inventory.selectedItem, null);
    await runner.run('fresh-click', ({ bot: active }) => active.clickWindow(36, 0, 0));
    assert.equal(packets.filter(p => p.name === 'window_click').length, 1);
    assert.equal(b.inventory.slots[36], null);
    assert.equal(b.inventory.selectedItem?.name, 'stone');
});

test('old action async descendants never inherit next action authority; completed tokens expire too', async () => {
    const b = installSkillCompatibility(bot());
    const packets = [];
    b._client = { write: (name, data) => packets.push({ name, ...data }) };
    const runner = createActionRunner(b);
    let late;
    let lateError;
    const deferred = new Promise(resolve => {
        late = resolve;
    });
    await runner.run('old', async () => {
        deferred.then(() => {
            try {
                b._client.write('use_item', { hand: 0 });
            } catch (error) {
                lateError = error;
            }
        });
    });
    await runner.run('new', async () => {
        late();
        await delay(5);
        b._client.write('block_place', { hand: 0 });
    });
    assert.match(lateError.message, /originating action/);
    assert.deepEqual(
        packets.map(p => p.name),
        ['block_place'],
    );
    assert.throws(() => b._client.write('window_click', {}), /originating action/);
});

test('cancelled owner keeps cleanup and transport/physics packets available, rejects other mutations', async () => {
    const b = installSkillCompatibility(bot());
    const packets = [];
    b._client = { write: (name, data) => packets.push({ name, ...data }) };
    const runner = createActionRunner(b);
    const controller = new AbortController();
    let release;
    const pending = runner.run(
        'old',
        async () => {
            await new Promise(resolve => {
                release = resolve;
            });
            for (const status of [1, 5]) b._client.write('block_dig', { status });
            for (const name of ['close_window', 'transaction', 'position', 'look', 'keep_alive', 'teleport_confirm'])
                b._client.write(name, {});
            for (const [name, data] of [
                ['block_dig', { status: 0 }],
                ['block_dig', { status: 2 }],
                ['block_dig', { status: 3 }],
                ['use_entity', {}],
                ['window_click', {}],
                ['held_item_slot', {}],
            ]) {
                assert.throws(() => b._client.write(name, data), /originating action/);
            }
        },
        { signal: controller.signal },
    );
    await delay(2);
    controller.abort();
    await assert.rejects(pending, /cancelled/);
    release();
    await delay(10);
    assert.deepEqual(
        packets.filter(p => p.name === 'block_dig').map(p => p.status),
        [1, 5],
    );
    assert.equal(packets.length, 8);
});

test('send_dm canonicalizes peer casing to registered roster name', async () => {
    const calls = [];
    const { run } = setup({
        peers: ['Peer'],
        mailbox: {
            sendDM: (...args) => {
                calls.push(args);
                return 1;
            },
        },
    });
    const response = await run('send_dm', { to: 'peer', text: 'hello' });
    assert.equal(response.details.recipient, 'Peer');
    assert.deepEqual(calls, [['Peer', 'hello']]);
});

test('send_dm to all reaches every teammate once', async () => {
    const calls = [];
    const { run } = setup({
        peers: ['Peer', 'Other'],
        mailbox: {
            sendDM: (...args) => {
                calls.push(args);
                return calls.length;
            },
        },
    });
    const response = await run('send_dm', { to: 'all', text: 'meet at the well' });
    assert.deepEqual(response.details.recipients, ['Peer', 'Other']);
    assert.deepEqual(calls, [
        ['Peer', 'meet at the well'],
        ['Other', 'meet at the well'],
    ]);
});

test('send_dm holds a second message to the same teammate for a short while', async () => {
    const calls = [];
    const { run } = setup({
        peers: ['Peer', 'Other'],
        mailbox: {
            sendDM: (...args) => {
                calls.push(args);
                return calls.length;
            },
        },
    });
    assert.equal((await run('send_dm', { to: 'Peer', text: 'one' })).details.sent, true);
    const again = await run('send_dm', { to: 'Peer', text: 'two' });
    assert.equal(again.details.sent, false);
    assert.match(again.details.reason, /carry on with your own part/);
    const all = await run('send_dm', { to: 'all', text: 'three' });
    assert.deepEqual(all.details.recipients, ['Other']);
    assert.deepEqual(
        calls.map(c => c[1]),
        ['one', 'three'],
    );
});

test('actual native inventory server held-slot echo is allowed once, only in its synchronous authoritative event', async () => {
    const { b, packets, require } = await nativeFixture();
    require('mineflayer/lib/plugins/inventory.js')(b, { hideErrors: true });
    require('mineflayer/lib/plugins/simple_inventory.js')(b);
    installSkillCompatibility(b);
    const runner = createActionRunner(b);
    assert.doesNotThrow(() => b._client.emit('held_item_slot', { slot: 2 }));
    assert.equal(b.quickBarSlot, 2);
    assert.deepEqual(packets, [{ name: 'held_item_slot', slotId: 2 }]);
    assert.throws(() => b._client.write('held_item_slot', { slotId: 2 }), /originating action/);
    b._client.prependListener('held_item_slot', packet => {
        assert.throws(() => b._client.write('held_item_slot', { slotId: (packet.slot + 1) % 9 }), /originating action/);
        assert.throws(() => b._client.write('use_item', {}), /originating action/);
    });
    b._client.on('held_item_slot', packet => {
        assert.throws(() => b._client.write('held_item_slot', { slotId: packet.slot }), /originating action/);
        assert.throws(() => b._client.write('held_item_slot', { slotId: (packet.slot + 1) % 9 }), /originating action/);
    });
    b._client.emit('held_item_slot', { slot: 3 });
    assert.deepEqual(packets.slice(1), [{ name: 'held_item_slot', slotId: 3 }]);
    b._client.removeAllListeners('held_item_slot');
    b._client.emit('held_item_slot', { slot: 4 });
    assert.throws(() => b._client.write('held_item_slot', { slotId: 4 }), /originating action/);
    await runner.run('active-slot', ({ bot: active }) => active.setQuickBarSlot(5));
    assert.equal(b.quickBarSlot, 5);
});

test('incoming held-slot event cannot mint echo authority for cancelled/completed action descendants', async () => {
    const { b, packets, require } = await nativeFixture();
    require('mineflayer/lib/plugins/inventory.js')(b, { hideErrors: true });
    require('mineflayer/lib/plugins/simple_inventory.js')(b);
    installSkillCompatibility(b);
    const runner = createActionRunner(b);
    let release;
    let observed;
    const deferred = new Promise(resolve => {
        release = resolve;
    });
    await runner.run('old', () => {
        observed = deferred.then(() =>
            assert.throws(() => b._client.emit('held_item_slot', { slot: 7 }), /originating action/),
        );
    });
    await runner.run('new', async () => {
        release();
        await observed;
    });
    assert.deepEqual(
        packets.filter(p => p.name === 'held_item_slot'),
        [],
    );
    const controller = new AbortController();
    let proceed;
    const pending = runner.run(
        'cancel',
        async () => {
            await new Promise(resolve => {
                proceed = resolve;
            });
            assert.throws(() => b._client.emit('held_item_slot', { slot: 8 }), /originating action/);
        },
        { signal: controller.signal },
    );
    await delay(2);
    controller.abort();
    await assert.rejects(pending, /cancelled/);
    proceed();
    await delay(5);
    assert.equal(packets.filter(p => p.name === 'held_item_slot').length, 0);
});

test('actual Mineflayer loader: compatibility must follow asynchronous plugin injection', async () => {
    const { EventEmitter } = await import('node:events');
    const { createRequire } = await import('node:module');
    const injectLoader = createRequire(import.meta.url)('mineflayer/lib/plugin_loader.js');
    const build = early => {
        const b = new EventEmitter();
        injectLoader(b, {});
        b.loadPlugin(target => {
            target.pathfinder = { setMovements: value => value };
        });
        if (early) installSkillCompatibility(b);
        assert.equal(b.pathfinder, undefined);
        b.emit('inject_allowed');
        if (!early) installSkillCompatibility(b);
        const movements = { canDig: true, allow1by1towers: true, scafoldingBlocks: [1] };
        b.pathfinder.setMovements(movements);
        return movements;
    };
    assert.equal(build(true).allowFreeMotion, undefined, 'reproduces pre-spawn compatibility missing the late plugin');
    const fixed = build(false);
    assert.equal(typeof fixed.allowFreeMotion, 'boolean');
    assert.equal(fixed.canDig, true);
});

test('coordinate schemas stay isolated across factories; deadlines remain optional', async () => {
    for (let i = 0; i < 5; i++) {
        let inspected = 0;
        const { tools, run } = setup({
            skills: {
                inspect: (_bot, ...xyz) => {
                    inspected++;
                    return xyz;
                },
            },
        });
        const inspect = tools.find(t => t.name === 'inspect_block');
        assert.deepEqual(inspect.parameters.required, ['x', 'y', 'z']);
        assert.equal('timeout_ms' in inspect.parameters.properties, false);
        for (const tool of tools) assert.equal(tool.parameters.required.includes('timeout_ms'), false, tool.name);
        for (const tool of tools.filter(t =>
            ['break_block', 'interact_block', 'open_container', 'sleep'].includes(t.name),
        )) {
            assert.deepEqual(tool.parameters.required, ['x', 'y', 'z']);
            assert.equal(tool.parameters.properties.timeout_ms.maximum, 120000);
            assert.notEqual(tool.parameters.properties, inspect.parameters.properties);
        }
        assert.deepEqual((await run('inspect_block', { x: -3, y: 64, z: 2 })).details, [-3, 64, 2]);
        assert.equal(inspected, 1);
        assert.equal((await run('inspect_block', { x: 0, y: 320, z: 0 })).isError, true);
        assert.equal((await run('inspect_block', { x: 0, y: 64, z: 0, timeout_ms: 1000 })).isError, true);
    }
});

test('native failure codes stay out of model-visible results and preserve successes', async () => {
    const { run } = setup({ skills: { equip: async () => true } });
    const success = await run('equip', { item: 'stone' });
    assert.deepEqual(success, {
        content: [{ type: 'text', text: '{"completed":true,"result":true,"log":""}' }],
        details: { completed: true, result: true, log: '' },
    });
    const invalid = await run('equip', {});
    assert.equal(failureCode(invalid), 'validation');
    assert.deepEqual(invalid, {
        content: [{ type: 'text', text: '{"error":"arguments.item is required","cancelled":false}' }],
        details: { error: 'arguments.item is required', cancelled: false },
        isError: true,
    });
    assert.equal(JSON.stringify(invalid).includes('failureCode'), false);
});

test('actual inherited inspection visibility error is classified without changing the error', async () => {
    const { b, run } = setup({ skills: survival });
    b.blockAt = () => null;
    const failed = await run('inspect_block', { x: 1, y: 64, z: 2 });
    assert.equal(failureCode(failed), 'not_visible_or_range');
    assert.equal(failed.details.error, 'Block at 1, 64, 2 is not visible within 8 blocks. Move or look around first.');
});

test('native cancellation and action deadline remain distinct, errors are not serialized as codes', async () => {
    const controller = new AbortController();
    controller.abort('PRIVATE_ABORT_SENTINEL');
    const { run } = setup({
        skills: {
            equip: async () => {
                await delay(15);
                return true;
            },
        },
    });
    const cancelled = await run('equip', { item: 'stone' }, controller.signal);
    assert.equal(failureCode(cancelled), 'cancellation');
    const timedOut = await run('equip', { item: 'stone', timeout_ms: 2 });
    assert.equal(failureCode(timedOut), 'timeout');
    assert.equal(timedOut.details.cancelled, true);
    await delay(20);
    for (const code of ['PRIVATE_CODE_SENTINEL', 'missing_item']) {
        const f = setup({
            skills: {
                inspect: () => {
                    throw Object.assign(new Error('PRIVATE_ERROR_SENTINEL'), { code });
                },
            },
        });
        assert.equal(failureCode(await f.run('inspect_block', { x: 1, y: 64, z: 2 })), 'unknown');
    }
});

test('creative profile permits creative gamemode and inventory provisioning only', async () => {
    let slots = 0;
    const { b, run } = setup({
        skills: {
            equip: async bot => {
                await bot.creative.setInventorySlot(36, {});
                return true;
            },
        },
    });
    b.pi_game_mode = 'creative';
    b.creative = {
        setInventorySlot: async () => {
            slots++;
        },
        startFlying: () => {
            throw new Error('flew');
        },
    };
    b.game.gameMode = 'survival';
    assert.equal((await run('equip', { item: 'stone' })).isError, true);
    b.game.gameMode = 'creative';
    assert.notEqual((await run('equip', { item: 'stone' })).isError, true);
    assert.equal(slots, 1);
});

test('inherited survival helpers accept creative when the profile asks for it', async () => {
    const survival = await import('../../src/skills/survival.js');
    const bot = {
        pi_game_mode: 'creative',
        game: { gameMode: 'creative' },
        modes: { isOn: () => false },
        entity: { position: { x: 0, y: 64, z: 0 } },
        blockAt: () => null,
    };
    await assert.rejects(survival.placeAt(bot, 'stone', 1, 64, 0), /not loaded/);
    bot.pi_game_mode = undefined;
    await assert.rejects(survival.placeAt(bot, 'stone', 1, 64, 0), /requires survival mode/);
});

test('fly_to flies in creative in cooperative steps, lands on request, refuses survival', async () => {
    const calls = [];
    const { b, run } = setup({});
    b.pi_game_mode = 'creative';
    b.game.gameMode = 'creative';
    b.entity.position = new Vec3(0, 64, 0);
    b.physics = { gravity: 0.08 };
    b.creative = {
        setInventorySlot: async () => {},
        startFlying: () => {
            calls.push('start');
            b.physics.gravity = 0;
        },
        stopFlying: () => {
            calls.push('stop');
            b.physics.gravity = 0.08;
        },
    };
    const r = await run('fly_to', { x: 3, y: 68, z: -1 });
    assert.equal(r.isError, undefined, JSON.stringify(r));
    assert.deepEqual(r.details.result.position, { x: 3, y: 68, z: -1 });
    assert.equal(r.details.result.flying, true);
    assert.equal(b.physics.gravity, 0);
    await run('fly_to', { x: 1, y: 66, z: 1, land: true });
    assert.deepEqual(calls, ['start', 'start', 'stop']);
    assert.deepEqual([b.entity.position.x, b.entity.position.y, b.entity.position.z], [1, 66, 1]);
    assert.equal(b.physics.gravity, 0.08);
    b.game.gameMode = 'survival';
    assert.equal((await run('fly_to', { x: 0, y: 64, z: 0 })).isError, true);
});

test('fly_to that never converges fails or times out without poisoning the runner or disconnecting', async () => {
    const b = bot();
    const runner = createActionRunner(b, { settleTimeoutMs: 200 });
    const tools = createGameTools({
        bot: b,
        actionRunner: runner,
        observe: async () => ({ state: { visible: true }, frame: null }),
    });
    const run = (name, args) => tools.find(t => t.name === name).execute('call-id', args);
    b.pi_game_mode = 'creative';
    b.game.gameMode = 'creative';
    b.physics = { gravity: 0.08 };
    b.creative = {
        setInventorySlot: async () => {},
        startFlying: () => {
            b.physics.gravity = 0;
        },
        stopFlying: () => {
            b.physics.gravity = 0.08;
        },
    };
    const stuck = new Vec3(0, 64, 0);
    stuck.add = () => stuck;
    b.entity.position = stuck;
    const deadline = await run('fly_to', { x: 0, y: 90, z: 0, timeout_ms: 300 });
    assert.equal(deadline.isError, true);
    assert.match(deadline.details.error, /deadline exceeded/);
    assert.equal(deadline.details.cancelled, true);
    assert.equal(failureCode(deadline), 'timeout');
    assert.equal(runner.status.blocked, false);
    assert.equal(
        b.calls.some(c => c[0] === 'quit'),
        false,
    );
    assert.equal(b.physics.gravity, 0.08);
    const stalled = await run('fly_to', { x: 0, y: 90, z: 0 });
    assert.equal(stalled.isError, true);
    assert.match(stalled.details.error, /stalled 26\.0 blocks/);
    assert.equal(failureCode(stalled), 'action_failed');
    assert.equal(runner.status.blocked, false);
    assert.equal(
        b.calls.some(c => c[0] === 'quit'),
        false,
    );
    b.entity.position = new Vec3(0, 64, 0);
    const ok = await run('fly_to', { x: 0, y: 66, z: 0 });
    assert.equal(ok.isError, undefined, JSON.stringify(ok));
    assert.deepEqual(ok.details.result.position, { x: 0, y: 66, z: 0 });
});

test('window round trips that never settle (craft, open_container) time out without poisoning the runner or disconnecting', async () => {
    const b = bot();
    b.registry = { itemsByName: { stick: { id: 1 } } };
    b.recipesFor = () => [{ result: { id: 1 } }];
    b.craft = () => new Promise(() => {});
    const chest = { name: 'chest', position: vector(1) };
    b.blockAt = () => chest;
    b.openContainer = () => new Promise(() => {});
    b.closeWindow = () => b.calls.push('closeWindow');
    const runner = createActionRunner(b, { settleTimeoutMs: 200 });
    const tools = createGameTools({
        bot: b,
        actionRunner: runner,
        observe: async () => ({ state: { visible: true }, frame: null }),
        world: { getNearestBlocks: () => [] },
        perception: { isBlockVisible: () => true },
    });
    const run = (name, args) => tools.find(t => t.name === name).execute('call-id', args);
    const craft = await run('craft', { item: 'stick', count: 1, timeout_ms: 300 });
    assert.equal(craft.isError, true);
    assert.match(craft.details.error, /deadline exceeded/);
    assert.equal(craft.details.cancelled, true);
    assert.equal(failureCode(craft), 'timeout');
    assert.equal(runner.status.blocked, false);
    assert.equal(
        b.calls.some(c => c[0] === 'quit'),
        false,
    );
    const open = await run('open_container', { x: 1, y: 64, z: 1, timeout_ms: 300 });
    assert.equal(open.isError, true);
    assert.match(open.details.error, /deadline exceeded/);
    assert.equal(failureCode(open), 'timeout');
    assert.equal(runner.status.blocked, false);
    assert.equal(
        b.calls.some(c => c[0] === 'quit'),
        false,
    );
    const made = [];
    b.inventory.items = () => made;
    b.craft = async () => {
        made.push({ name: 'stick', count: 1, type: 1 });
    };
    const ok = await run('craft', { item: 'stick', count: 2 });
    assert.equal(ok.isError, undefined, JSON.stringify(ok));
    assert.equal(ok.details.result.repetitions, 2);
});

test('eat interrupted mid-consume settles on abort without poisoning the runner or disconnecting', async () => {
    const b = bot();
    let consumeCalls = 0;
    const consume = async (active, item) => {
        consumeCalls++;
        assert.equal(item, 'bread');
        await active.consume();
        return true;
    };
    b.consume = () => new Promise(() => {});
    const runner = createActionRunner(b, { settleTimeoutMs: 200 });
    const tools = createGameTools({
        bot: b,
        actionRunner: runner,
        skills: { consume },
        observe: async () => ({ state: { visible: true }, frame: null }),
        world: { getNearestBlocks: () => [] },
        perception: { isBlockVisible: () => true },
    });
    const run = (name, args, signal) => tools.find(t => t.name === name).execute('call-id', args, signal);
    const controller = new AbortController();
    const pending = run('eat', { item: 'bread' }, controller.signal);
    await delay(50);
    controller.abort();
    const eat = await pending;
    assert.equal(eat.isError, true);
    assert.equal(eat.details.cancelled, true);
    assert.equal(failureCode(eat), 'cancellation');
    assert.equal(runner.status.blocked, false);
    assert.equal(
        b.calls.some(c => c[0] === 'quit'),
        false,
    );
    assert.ok(b.calls.includes('itemStop'));
    b.consume = async () => {};
    const ok = await run('eat', { item: 'bread' });
    assert.equal(ok.isError, undefined, JSON.stringify(ok));
    assert.equal(ok.details.result, true);
    assert.equal(consumeCalls, 2);
});

test('un-awaited Mineflayer write refused after abort (openBlock -> activateBlock) is a tagged AbortError, not a poison', async () => {
    const b = installSkillCompatibility(bot());
    const packets = [];
    b._client = { write: (name, data) => packets.push({ name, ...data }) };
    const chest = { name: 'chest', position: vector(1) };
    b.blockAt = () => chest;
    b.lookAt = async () => {
        await delay(40);
    };
    let late;
    b.activateBlock = async block => {
        await b.lookAt(block.position);
        b._client.write('block_place', { location: block.position });
    };
    b.openContainer = block => {
        b.activateBlock(block).catch(error => {
            late = error;
        });
        return new Promise(() => {});
    };
    b.closeWindow = () => b.calls.push('closeWindow');
    const runner = createActionRunner(b, { settleTimeoutMs: 200 });
    const tools = createGameTools({
        bot: b,
        actionRunner: runner,
        observe: async () => ({ state: { visible: true }, frame: null }),
        world: { getNearestBlocks: () => [] },
        perception: { isBlockVisible: () => true },
    });
    const controller = new AbortController();
    const pending = tools
        .find(t => t.name === 'open_container')
        .execute('call-id', { x: 1, y: 64, z: 1 }, controller.signal);
    await delay(10);
    controller.abort();
    const open = await pending;
    assert.equal(open.isError, true);
    assert.equal(failureCode(open), 'cancellation');
    await delay(80);
    assert.equal(
        packets.some(p => p.name === 'block_place'),
        false,
        'late packet must not reach the server',
    );
    assert.equal(late?.name, 'AbortError');
    assert.equal(late?.code, LATE_MUTATION_REFUSED);
    assert.equal(runner.status.blocked, false);
    assert.equal(
        b.calls.some(c => c[0] === 'quit'),
        false,
    );
    b.openContainer = async () => ({ slots: [] });
    const ok = await tools.find(t => t.name === 'open_container').execute('call-id', { x: 1, y: 64, z: 1 });
    assert.equal(ok.isError, undefined, JSON.stringify(ok));
});

test('craft reports a failure instead of success when the server never hands over the item', async () => {
    const b = bot();
    b.registry = { itemsByName: { wooden_sword: { id: 9 } }, items: {} };
    b.recipesFor = () => [{ result: { id: 9, count: 1 } }];
    let crafts = 0;
    b.craft = () => {
        crafts++;
    };
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => [] },
        perception: { isBlockVisible: () => false },
    });
    const out = await run('craft', { item: 'wooden_sword', count: 1 });
    assert.equal(crafts, 2);
    assert.equal(failureCode(out), 'action_failed');
    assert.match(out.details.error, /did not hand over the wooden_sword/);
});

test('craft does not craft twice when the server takes the ingredients but hands the item over late', async () => {
    const b = bot();
    b.registry = {
        itemsByName: { oak_planks: { id: 7 }, oak_log: { id: 3 } },
        items: { 3: { name: 'oak_log' }, 7: { name: 'oak_planks' } },
    };
    b.recipesFor = () => [
        {
            result: { id: 7, count: 4 },
            delta: [
                { id: 3, count: -1 },
                { id: 7, count: 4 },
            ],
        },
    ];
    const inv = [{ name: 'oak_log', count: 2, type: 3 }];
    b.inventory.items = () => inv.filter(i => i.count > 0);
    let crafts = 0;
    b.craft = () => {
        crafts++;
        inv[0].count -= 1;
        setTimeout(() => inv.push({ name: 'oak_planks', count: 4, type: 7 }), 700);
    };
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => [] },
        perception: { isBlockVisible: () => false },
    });
    const out = await run('craft', { item: 'oak_planks', count: 4 });
    assert.equal(crafts, 1, JSON.stringify(out.details).slice(0, 300));
    assert.equal(out.details.result.crafted, 4);
});

test('a queued action gets its full deadline from when it starts, not from when it was queued', async () => {
    const b = installSkillCompatibility(bot());
    const runner = createActionRunner(b);
    const first = runner.run('first', () => delay(60), { timeoutMs: 1000 });
    const second = runner.run('second', () => delay(80).then(() => 'done'), { timeoutMs: 100 });
    await first;
    assert.equal(await second, 'done'); // 60ms queued + 80ms running > 100ms, yet it finishes
    const slow = runner.run('slow', () => delay(500), { timeoutMs: 50 });
    await assert.rejects(slow, /slow was still running and was stopped/);
});

test('eat refuses a non-food item at once and lists what you can eat', async () => {
    let consumed = 0;
    const { b, run } = setup({ skills: { consume: async () => consumed++ } });
    b.registry = { foodsByName: { bread: {}, apple: {} } };
    b.inventory.items = () => [
        { name: 'oak_planks', count: 20 },
        { name: 'bread', count: 2 },
    ];
    const r = await run('eat', { item: 'oak_planks' });
    assert.equal(r.isError, true);
    assert.match(r.details.error, /oak_planks is not food\. You can eat: bread\./);
    assert.equal(consumed, 0);
});
test('work waits for a running reflex to get clear; fight-or-flight choices do not', async () => {
    const order = [];
    const { b, run } = setup({
        optionalTools: ['select_hotbar'],
        skills: {
            selectHotbar: async () => order.push('work') && true,
            equip: async () => order.push('equip') && true,
        },
    });
    let finish;
    b.pi_reflex = { done: new Promise(r => (finish = r)) };
    const work = run('select_hotbar', { slot: 1 });
    await delay(300);
    assert.deepEqual(order, [], 'work did not start during the reflex');
    await run('equip', { item: 'stone_sword' });
    assert.deepEqual(order, ['equip'], 'equip took over at once');
    b.pi_reflex = null;
    finish();
    const r = await work;
    assert.deepEqual(order, ['equip', 'work']);
    assert.match(r.details.log, /Waited \d+ s for your reflexes/);
});
test('an attack on a target that is already gone fails without cancelling a running reflex', async () => {
    const { b, run } = setup();
    const emitted = [];
    b.emit = ev => emitted.push(ev);
    b.entities = {};
    const r = await run('attack', { id: 1689 });
    assert.equal(r.isError, true);
    assert.match(r.details.error, /Entity 1689 is not here/);
    assert.equal(emitted.includes('pi_action_requested'), false, 'the reflex was not told to yield');
});
test('an attack that would stop at once for low health fails without cancelling a running reflex', async () => {
    const { b, run } = setup();
    const emitted = [];
    b.emit = ev => emitted.push(ev);
    b.health = 3.5;
    b.entities = {
        ...b.entities,
        3272: { id: 3272, name: 'zombie', type: 'hostile', position: b.entity.position.offset(1.5, 0, 0) },
    };
    const r = await run('attack', { id: 3272 });
    assert.equal(r.isError, true);
    assert.match(r.details.error, /health is 3.5, at or below stop_at_health 6/);
    assert.equal(emitted.includes('pi_action_requested'), false, 'the reflex was not told to yield');
});
test('an attack on a target out of sight fails without cancelling a running reflex', async () => {
    const b = bot();
    const emitted = [];
    b.emit = ev => emitted.push(ev);
    b.entities = { 1442: { id: 1442, name: 'skeleton', type: 'hostile', position: vector(12), visible: false } };
    b.lookAt = async () => {};
    const { run } = setup({ bot: b, perception: { isEntityVisible: (_b, e) => Boolean(e?.visible) } });
    const r = await run('attack', { id: 1442 });
    assert.equal(r.isError, true);
    assert.match(r.details.error, /not visible within 24 blocks/);
    assert.equal(emitted.includes('pi_action_requested'), false, 'the reflex was not told to yield');
});
test('an attack on something within melee range starts even when no sight line to it is found', async () => {
    const b = bot();
    const emitted = [];
    b.emit = ev => emitted.push(ev);
    b.entities = { 1975: { id: 1975, name: 'zombie', type: 'hostile', position: vector(1.75), visible: false } };
    b.lookAt = async () => {};
    const { run } = setup({ bot: b, perception: { isEntityVisible: (_b, e) => Boolean(e?.visible) } });
    const r = await run('attack', { id: 1975, seconds: 1 });
    assert.doesNotMatch(JSON.stringify(r.details), /not visible within 24 blocks/);
});
test('an attack that is being lost stops early and says so, before health runs low', async () => {
    const b = bot();
    b.health = 20;
    const z = { id: 7, name: 'zombie', type: 'hostile', position: vector(1.75), health: 20 };
    b.entities = { 7: z };
    b.lookAt = async () => {};
    // Each swing lands 1 damage and the zombie lands 3 back.
    b.attack = () => {
        z.health -= 1;
        b.health -= 3;
    };
    const { run } = setup({ bot: b, perception: { isEntityVisible: () => true } });
    const r = await run('attack', { id: 7, seconds: 20 });
    const res = r.details.result ?? r.details;
    assert.equal(res.stoppedBecause, 'losing', JSON.stringify(res));
    assert.ok(b.health > 6, `stopped at ${b.health}, above the low-health stop`);
});
test('an attack at low health stops when a second mob is hitting you too', async () => {
    const b = bot();
    b.health = 9;
    const z = { id: 7, name: 'zombie', type: 'hostile', position: vector(1.75), health: 20 };
    b.entities = { 7: z };
    b.lookAt = async () => {};
    // The target does no damage; another zombie behind lands 2 a swing.
    b.attack = () => {
        z.health -= 1;
        b.health -= 2;
        (b.pi_attackAlsoHitBy ??= new Set()).add('Zombie (id 8)');
    };
    const { run } = setup({ bot: b, perception: { isEntityVisible: () => true } });
    const r = await run('attack', { id: 7, seconds: 20, stop_at_health: 1 });
    const res = r.details.result ?? r.details;
    assert.equal(res.stoppedBecause, 'outnumbered', JSON.stringify(res));
    assert.ok(b.health >= 5, `stopped at ${b.health}`);
});
test('post_chat does not repeat itself while nobody speaks, and speaks again once someone has', async () => {
    const { b, run } = setup();
    const listeners = {};
    b.on = (ev, fn) => (listeners[ev] = fn);
    const fresh = setup({ bot: b });
    const say = text => fresh.run('post_chat', { text });
    assert.equal((await say('Wood collection is complete. I dropped 25 logs. Standing by.')).details.posted, true);
    const again = await say('Wood collection task is complete, I dropped 25 oak logs. Standing by for orders.');
    assert.equal(again.details.posted, false);
    assert.match(again.details.reason, /call wait/);
    assert.equal(
        (await say('Heading to the forest to the east for more wood.')).details.posted,
        true,
        'new content is posted',
    );
    await delay(5);
    listeners.chat('Tester', 'did you get the wood?');
    assert.equal((await say('Wood collection is complete. I dropped 25 logs. Standing by.')).details.posted, true);
    void run;
});

test('the same call failing the same way again says it was repeated', async () => {
    const { run } = setup({});
    const box = { x1: -15, y1: 60, z1: -15, x2: 25, y2: 85, z2: 25 };
    const first = await run('break_area', box);
    assert.equal(first.isError, true);
    assert.doesNotMatch(first.details.error, /exact call/);
    const second = await run('break_area', box);
    assert.match(second.details.error, /made this exact call 2 times/);
    const other = await run('break_area', { ...box, x2: 24 });
    assert.doesNotMatch(other.details.error, /exact call/);
});

test('gather never digs out the leaves it stands on over a long drop', async () => {
    const { createRequire } = await import('node:module');
    const b = bot();
    b.registry = createRequire(import.meta.url)('minecraft-data')('1.21.6');
    b.inventory.items = () => [];
    // On a tree top: leaves at y=74..76 under the agent, the log it wants far below at y=67.
    b.entity.position = new Vec3(0.5, 77, 0.5);
    const cells = new Map([
        ['0,76,0', 'oak_leaves'],
        ['0,75,0', 'oak_leaves'],
        ['0,74,0', 'oak_leaves'],
        ['0,67,0', 'oak_log'],
        ['0,66,0', 'dirt'],
    ]);
    const blockAt = p => {
        const name = cells.get(`${p.x},${p.y},${p.z}`) ?? 'air';
        return {
            name,
            position: new Vec3(p.x, p.y, p.z),
            boundingBox: name === 'air' ? 'empty' : 'block',
            diggable: true,
            canHarvest: () => true,
        };
    };
    b.blockAt = blockAt;
    const dug = [];
    b.dig = async block => {
        dug.push(`${block.position.x},${block.position.y},${block.position.z}`);
        cells.delete(dug.at(-1));
    };
    b.pathfinder.goto = async () => {};
    b.world = b.world ?? {};
    b.world.raycast = (from, dir, range) => {
        for (let t = 0; t <= range; t += 0.1) {
            const p = from.plus(dir.scaled(t)).floored();
            if (cells.has(`${p.x},${p.y},${p.z}`)) return blockAt(p);
        }
        return null;
    };
    const { run } = setup({
        bot: b,
        world: { getNearestBlocks: () => [blockAt(new Vec3(0, 67, 0))] },
        perception: { isBlockVisible: () => false },
    });
    await run('gather', { block: 'oak_log', count: 1 });
    assert.ok(!dug.includes('0,76,0'), `dug ${dug.join(' ')}`);
});
