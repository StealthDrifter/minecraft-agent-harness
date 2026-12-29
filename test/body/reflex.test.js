import assert from 'node:assert/strict';
import test from 'node:test';
import { bestWeapon, fleeOutcome, reflexChoice } from '../../src/body/reflex.js';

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

test('the note after a reflex run says how far it got and whether it fell short', () => {
    assert.equal(
        fleeOutcome({ distanceNow: 26.89, safe: false, stoppedBecause: 'time limit' }),
        '; after the run you were 27 blocks from it, short of the distance flee aims for',
    );
    assert.equal(fleeOutcome({ distanceNow: 44.2, safe: true }), '; after the run you were 44 blocks from it');
    assert.equal(fleeOutcome({ error: 'Stopped by explicit request' }), '');
});

test('the reflex draws the best weapon carried: a sword over an axe, better material first', () => {
    const items = [
        { name: 'stone_axe' },
        { name: 'oak_planks' },
        { name: 'wooden_sword' },
        { name: 'iron_axe' },
        { name: 'stone_sword' },
    ];
    assert.equal(bestWeapon(items).name, 'stone_sword');
    assert.equal(bestWeapon([{ name: 'iron_axe' }, { name: 'stone_axe' }]).name, 'iron_axe');
    assert.equal(bestWeapon([{ name: 'stone_pickaxe' }, { name: 'dirt' }]), null);
    assert.equal(bestWeapon(), null);
});
