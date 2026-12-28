import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { surroundings } from '../../src/tools/game/observation.js';

// Flat ground whose top block is y=69, with a 1x1 shaft dug down to y=60 at x=0,z=0.
const world = (y0, roofed = false) => ({
    entity: { position: new Vec3(0.5, y0, 0.5) },
    blockAt: p => {
        const x = Math.floor(p.x),
            y = Math.floor(p.y),
            z = Math.floor(p.z);
        const shaft = x === 0 && z === 0 && y >= 60;
        const solid = (y <= 69 && !shaft) || (roofed && x === 0 && z === 0 && y === 75);
        return { name: solid ? 'stone' : 'air', boundingBox: solid ? 'block' : 'empty' };
    },
});

test('surroundings reports open sky and the ground height around you', () => {
    assert.deepEqual(surroundings(world(60)), { openSkyAbove: true, groundSurfaceAroundY: 69 });
    assert.deepEqual(surroundings(world(60, true)), { openSkyAbove: false, groundSurfaceAroundY: 69 });
});
