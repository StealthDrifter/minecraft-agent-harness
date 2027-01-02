import assert from 'node:assert/strict';
import test from 'node:test';
import { Vec3 } from 'vec3';
import { createHelpers } from '../../src/tools/game/helpers.js';

// A 3x3 plank tower 6 high on flat ground (top at y=76), the agent standing on it at y=77.
function towerWorld({ health = 20, half = 1 } = {}) {
    const solid = new Set();
    for (let x = 2; x <= 16; x++) for (let z = -3; z <= 11; z++) solid.add(`${x},70,${z}`);
    for (let x = 9 - half; x <= 9 + half; x++)
        for (let z = 4 - half; z <= 4 + half; z++) for (let y = 71; y <= 76; y++) solid.add(`${x},${y},${z}`);
    const key = p => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    const bot = {
        health,
        entity: { position: new Vec3(9.54, 77, 4.43), onGround: true },
        blockAt: p =>
            solid.has(key(p))
                ? { name: 'oak_planks', boundingBox: 'block', position: p.floored() }
                : { name: 'air', boundingBox: 'empty', position: p.floored() },
        lookedAt: null,
        lookAt: async p => (bot.lookedAt = p),
        setControlState: (k, v) => {
            if (k === 'forward' && v)
                setTimeout(() => (bot.entity.position = new Vec3(bot.lookedAt.x, 71, bot.lookedAt.z)), 100);
        },
        clearControlStates: () => {},
    };
    return bot;
}

test('stepDown jumps off the edge of a built tower when health allows the fall', async () => {
    const bot = towerWorld();
    const h = createHelpers({ perception: {}, world: {} });
    const r = await h.stepDown(bot, null);
    assert.ok(r, 'expected a step down');
    assert.equal(r.drop, 6);
    assert.equal(bot.entity.position.y, 71);
});

test('stepDown stays put when the fall would leave too little health', async () => {
    const bot = towerWorld({ health: 10 });
    const h = createHelpers({ perception: {}, world: {} });
    assert.equal(await h.stepDown(bot, null), null);
    assert.equal(bot.entity.position.y, 77);
});

test('stepDown walks to an edge a few steps away from the middle of a wide roof', async () => {
    const bot = towerWorld({ half: 3 }); // 7x7 top: the nearest open cell is 4 blocks from the middle
    const h = createHelpers({ perception: {}, world: {} });
    const r = await h.stepDown(bot, null);
    assert.ok(r, 'expected a step down');
    assert.equal(r.drop, 6);
    assert.equal(bot.entity.position.y, 71);
});
