import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { doorFacingYaw } from '../../src/skills/skills.js';

// solid holds "x,z" (both door levels) or "x,y,z" (one level only).
const botWith = (solid, at) => ({
    entity: { position: new Vec3(...at) },
    blockAt: p => ({
        boundingBox: solid.has(`${p.x},${p.z}`) || solid.has(`${p.x},${p.y},${p.z}`) ? 'block' : 'empty',
    }),
});

test('a door faces across the wall it sits in, looking from where you stand toward it', () => {
    const cell = new Vec3(0, 64, 0);
    const wallAlongX = new Set(['1,0', '-1,0']);
    // Standing beside the doorway in line with the wall still gives north/south, never east/west.
    assert.equal(doorFacingYaw(botWith(wallAlongX, [3.5, 64, -0.5]), cell), Math.PI);
    assert.equal(doorFacingYaw(botWith(wallAlongX, [3.5, 64, 2.5]), cell), 0);
    const wallAlongZ = new Set(['0,1', '0,-1']);
    assert.equal(doorFacingYaw(botWith(wallAlongZ, [-2.5, 64, 3.5]), cell), -Math.PI / 2);
    assert.equal(doorFacingYaw(botWith(wallAlongZ, [2.5, 64, 3.5]), cell), Math.PI / 2);
    assert.equal(doorFacingYaw(botWith(new Set(), [2.5, 64, 0.5]), cell), null);
});

test('a door in a wall on a slope still faces across it when the ground outside reaches the door', () => {
    const cell = new Vec3(0, 64, 0);
    // Wall along z; the hill outside (x=-1) fills the bottom door level only.
    const slope = new Set(['0,1', '0,-1', '-1,64,0']);
    assert.equal(doorFacingYaw(botWith(slope, [2.5, 64, 3.5]), cell), Math.PI / 2);
});
