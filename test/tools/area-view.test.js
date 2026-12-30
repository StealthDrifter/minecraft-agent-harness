import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { areaView } from '../../src/tools/game/area-view.js';

// A 3x3 ring of planks at y=65 around (0,0) with one gap at (1,65,0), stone floor at y=64.
function world(hidden = () => false) {
    const at = (x, y, z) => {
        if (y === 64) return 'stone';
        if (y === 65 && Math.max(Math.abs(x), Math.abs(z)) === 1 && !(x === 1 && z === 0)) return 'oak_planks';
        return 'air';
    };
    const bot = {
        entity: { position: new Vec3(0.5, 65, 0.5) },
        blockAt: p => ({ name: at(p.x, p.y, p.z), position: new Vec3(p.x, p.y, p.z) }),
    };
    return { bot, seen: b => !hidden(b) };
}

test('view_area draws one grid per layer with a legend, you at your cell', () => {
    const { bot, seen } = world();
    const v = areaView(bot, seen, { x1: -1, z1: -1, x2: 1, z2: 1, y: 64, layers: 2 });
    assert.deepEqual(
        v.layers.map(l => l.y),
        [65, 64],
    );
    const planks = Object.entries(v.legend).find(([, n]) => n === 'oak_planks')[0];
    const stone = Object.entries(v.legend).find(([, n]) => n === 'stone')[0];
    assert.deepEqual(v.layers[0].rows, [`z=-1 ${planks.repeat(3)}`, `z=0 ${planks}@.`, `z=1 ${planks.repeat(3)}`]);
    assert.deepEqual(v.layers[1].rows, [`z=-1 ${stone.repeat(3)}`, `z=0 ${stone.repeat(3)}`, `z=1 ${stone.repeat(3)}`]);
    assert.match(v.reading, /column = x from -1 \(left, west\) to 1/);
});

test('view_area marks cells out of line of sight with ? and refuses oversized areas', () => {
    const { bot, seen } = world(b => b.position.z === 1);
    const v = areaView(bot, seen, { x1: -1, z1: -1, x2: 1, z2: 1, y: 65, layers: 1 });
    assert.equal(v.layers[0].rows[2], 'z=1 ???');
    assert.throws(() => areaView(bot, seen, { x1: 0, z1: 0, x2: 30, z2: 0 }), /at most 24/);
});

test('view_area says why when nothing in the area is in sight', () => {
    const { bot, seen } = world(() => true);
    const v = areaView(bot, seen, { x1: -1, z1: -1, x2: 1, z2: 1, y: 70, layers: 1 });
    assert.match(v.note, /None of that area is in your line of sight from 0,65,0/);
    assert.equal(areaView(world().bot, world().seen, { x1: -1, z1: -1, x2: 1, z2: 1, y: 65 }).note, undefined);
});
