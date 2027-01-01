import test from 'node:test';
import assert from 'node:assert/strict';
import { ringOpenings } from '../../src/body/openings.js';

// A 5x5 hut from 0,64,0 to 4,66,4: walls at y64-65 and a roof at y66.
function hut({ holes = [], door = null } = {}) {
    const solid = new Set();
    for (let x = 0; x <= 4; x++)
        for (let z = 0; z <= 4; z++) {
            solid.add(`${x},66,${z}`);
            if (x === 0 || x === 4 || z === 0 || z === 4) for (const y of [64, 65]) solid.add(`${x},${y},${z}`);
        }
    for (const h of holes) solid.delete(h);
    return (x, y, z) => {
        const k = `${x},${y},${z}`;
        if (door && door.includes(k)) return { name: 'oak_door', boundingBox: 'block' };
        return solid.has(k) ? { name: 'oak_planks', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' };
    };
}
const area = { from: { x: 0, y: 64, z: 0 }, to: { x: 4, y: 66, z: 4 } };

test('a closed hut has no openings', () => {
    assert.deepEqual(ringOpenings(area, hut()), { openingsInOuterWalls: 0 });
});

test('holes in a mostly built wall are listed; a door is not a hole', () => {
    const r = ringOpenings(area, hut({ holes: ['2,64,0', '2,65,0', '4,65,3'], door: ['2,64,0', '2,65,0'] }));
    assert.equal(r.openingsInOuterWalls, 1);
    assert.deepEqual(r.openings, [{ x: 4, y: 65, z: 3 }]);
});

test('a layer that is mostly empty (a half-built wall, open ground) is not reported cell by cell', () => {
    const holes = [];
    for (let x = 0; x <= 4; x++) for (let z = 0; z <= 4; z++) if (x !== 0) holes.push(`${x},65,${z}`);
    const r = ringOpenings(area, hut({ holes }));
    assert.equal(r.openingsInOuterWalls, 0);
});

test('lines and towers are not houses', () => {
    assert.equal(ringOpenings({ from: { x: 0, y: 64, z: 0 }, to: { x: 9, y: 64, z: 1 } }, hut()), null);
});

test('a stray block outside the walls does not move the walls onto open ground', () => {
    const base = hut({ holes: ['4,65,3'] });
    const withStray = (x, y, z) =>
        x === -1 && y === 64 && z === 2 ? { name: 'oak_planks', boundingBox: 'block' } : base(x, y, z);
    const r = ringOpenings({ from: { x: -1, y: 64, z: 0 }, to: { x: 4, y: 66, z: 4 } }, withStray);
    assert.equal(r.openingsInOuterWalls, 1);
    assert.deepEqual(r.openings, [{ x: 4, y: 65, z: 3 }]);
});

test('a roof overhang and a few blocks outside one wall do not make a phantom wall', () => {
    // The r130 case: the roof runs one row past the north wall and two stray blocks sit in that row,
    // so the outer row is about half full; the real wall one row in is full.
    const base = hut();
    const extra = new Set(['0,66,-1', '1,66,-1', '2,66,-1', '3,66,-1', '4,66,-1', '0,64,-1', '1,65,-1']);
    const blockAt = (x, y, z) =>
        extra.has(`${x},${y},${z}`) ? { name: 'oak_planks', boundingBox: 'block' } : base(x, y, z);
    const r = ringOpenings({ from: { x: 0, y: 64, z: -1 }, to: { x: 4, y: 66, z: 4 } }, blockAt);
    assert.deepEqual(r, { openingsInOuterWalls: 0 });
});

test('a half-built wall is still the wall, not skipped for the room behind it', () => {
    const holes = ['1,64,0', '2,64,0', '3,64,0', '1,65,0', '2,65,0', '3,65,0', '0,65,0'];
    const r = ringOpenings(area, hut({ holes }));
    assert.ok(
        r.openings.some(o => o.z === 0),
        JSON.stringify(r),
    );
});

test('a wall shared with the neighbour house is not a row of holes', () => {
    // The agent built only x=1..4; its west wall is the neighbour's east wall at x=0.
    const base = hut();
    const mine = (x, y, z) => base(x, y, z);
    const r = ringOpenings({ from: { x: 1, y: 64, z: 0 }, to: { x: 4, y: 66, z: 4 } }, mine);
    assert.deepEqual(r, { openingsInOuterWalls: 0 });
});
