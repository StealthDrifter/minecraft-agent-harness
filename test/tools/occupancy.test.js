import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { bodiesIn } from '../../src/tools/game/occupancy.js';

test('bodiesIn finds you or another player overlapping a cell, and ignores dropped items', () => {
    const self = { position: new Vec3(-15.5, 65, 20.5), width: 0.6, height: 1.8 };
    const active = {
        entity: self,
        entities: {
            1: self,
            2: { name: 'player', username: 'Nora', position: new Vec3(3.5, 65, 3.5), width: 0.6, height: 1.8 },
            3: { name: 'item', position: new Vec3(5.5, 65, 5.5) },
        },
    };
    assert.deepEqual(bodiesIn(active, { x: -16, y: 65, z: 20 }), ['you']);
    assert.deepEqual(bodiesIn(active, { x: -17, y: 66, z: 20 }), []); // body spans x -15.8..-15.2
    assert.deepEqual(bodiesIn(active, { x: -16, y: 66, z: 20 }), ['you']); // head height
    assert.deepEqual(bodiesIn(active, { x: 3, y: 65, z: 3 }), ['Nora']);
    assert.deepEqual(bodiesIn(active, { x: 5, y: 65, z: 5 }), []);
});

test('a body near a cell edge also occupies the neighbouring cell', () => {
    const self = { position: new Vec3(-15.9, 65, 20.5), width: 0.6, height: 1.8 };
    assert.deepEqual(bodiesIn({ entity: self, entities: {} }, { x: -17, y: 65, z: 20 }), ['you']);
});
