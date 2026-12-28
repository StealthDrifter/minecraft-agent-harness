import assert from 'node:assert/strict';
import test from 'node:test';
import { reflexChoice } from '../../src/body/reflex.js';

test('reflex swings back at a fair fight and runs from one it is losing', () => {
    assert.equal(reflexChoice({ health: 20, hostilesNear: 1, armed: false }), 'fight');
    assert.equal(reflexChoice({ health: 14, hostilesNear: 2, armed: true }), 'fight');
    assert.equal(reflexChoice({ health: 8, hostilesNear: 1, armed: true }), 'flee');
    assert.equal(reflexChoice({ health: 20, hostilesNear: 3, armed: true }), 'flee');
    assert.equal(reflexChoice({ health: 20, hostilesNear: 2, armed: false }), 'flee');
    assert.equal(reflexChoice({ health: 14, hostilesNear: 1, armed: false }), 'flee');
    assert.equal(reflexChoice({ health: 14, hostilesNear: 1, armed: true }), 'fight');
    assert.equal(reflexChoice({ health: 20, hostilesNear: 1, armed: true, ranged: true }), 'flee');
});
