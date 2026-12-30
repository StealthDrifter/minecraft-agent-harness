import test from 'node:test';
import assert from 'node:assert/strict';
import mcData from 'minecraft-data';
import { unknownName } from '../../src/tools/game/failures.js';
import { gatherTypes, lookAtGoal } from '../../src/tools/game/gathering.js';
import { placedForms } from '../../src/tools/game/placement.js';

const registry = mcData('1.21.6');

test('unknown item names suggest the real ones', () => {
    assert.match(unknownName(registry, 'item', 'sticks'), /Did you mean stick\?/);
    assert.match(unknownName(registry, 'item', 'birch_pickaxe'), /Similar names: wooden_pickaxe, stone_pickaxe/);
    assert.match(unknownName(registry, 'item', 'plank'), /oak_planks/);
    assert.match(unknownName(registry, 'item', 'cobble'), /Similar names: cobblestone/);
    assert.equal(unknownName(registry, 'item', 'zzqx'), 'Unknown item zzqx.');
});

test('gather digs the natural blocks that drop a requested item', () => {
    assert.deepEqual(gatherTypes(registry, 'coal'), ['coal_ore', 'deepslate_coal_ore']);
    assert.deepEqual(gatherTypes(registry, 'cobblestone'), ['cobblestone', 'stone']);
    assert.deepEqual(gatherTypes(registry, 'flint'), ['gravel']);
    assert.deepEqual(gatherTypes(registry, 'wheat_seeds'), ['fern', 'short_grass', 'tall_grass', 'large_fern']);
    assert.deepEqual(gatherTypes(registry, 'oak_sapling'), ['oak_sapling', 'oak_leaves']);
    assert.deepEqual(gatherTypes(registry, 'stick'), ['dead_bush']);
    assert.ok(gatherTypes(registry, 'dirt').includes('grass_block'));
    assert.ok(!gatherTypes(registry, 'dirt').includes('farmland'));
    assert.deepEqual(gatherTypes(registry, 'oak_log'), ['oak_log']);
    assert.deepEqual(gatherTypes(registry, 'bread'), []);
});

test('placed items count as placed when they show up as their crop or wire block', () => {
    assert.ok(placedForms(registry, 'wheat_seeds').includes('wheat'));
    assert.ok(placedForms(registry, 'carrot').includes('carrots'));
    assert.ok(placedForms(registry, 'redstone').includes('redstone_wire'));
    assert.deepEqual(placedForms(registry, 'oak_planks'), ['oak_planks']);
});

test('blocks without a collision shape are approached by distance, solid ones by a visible face', () => {
    class GoalNear {
        constructor(x, y, z, r) {
            Object.assign(this, { kind: 'near', r });
        }
    }
    class GoalLookAtBlock {
        constructor() {
            this.kind = 'look';
        }
    }
    const goals = { GoalNear, GoalLookAtBlock };
    const at = { x: 3, y: 64, z: 3 };
    assert.equal(lookAtGoal(goals, { position: at, boundingBox: 'empty' }, null).kind, 'near');
    assert.equal(lookAtGoal(goals, { position: at, boundingBox: 'block' }, null).kind, 'look');
});
