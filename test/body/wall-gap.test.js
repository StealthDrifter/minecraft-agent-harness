import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { Vec3 } from 'vec3';
import { clearWallOverlap, installWallGap } from '../../src/body/wall-gap.js';

test('a player flush against a wall is moved off the block boundary it overlaps by one ulp', () => {
    const p = new Vec3(12.3, 68.42, 2.3);
    assert.ok(p.z - 0.3 < 2, 'the overlap this guards against');
    assert.equal(clearWallOverlap(p), true);
    assert.ok(p.z - 0.3 > 2 && p.z - 0.3 < 2 + 1e-5, String(p.z));
    assert.ok(p.x - 0.3 > 12 && p.x - 0.3 < 12 + 1e-5, String(p.x));
    assert.equal(p.y, 68.42);
    const q = new Vec3(-4.3, 70, 7.7);
    clearWallOverlap(q);
    assert.ok(q.x + 0.3 < -4 && q.x + 0.3 > -4 - 1e-5, String(q.x));
    assert.ok(q.z + 0.3 < 8 && q.z + 0.3 > 8 - 1e-5, String(q.z));
});

test('a player away from block boundaries is left where it is', () => {
    const p = new Vec3(12.5, 68, 2.45);
    assert.equal(clearWallOverlap(p), false);
    assert.deepEqual([p.x, p.y, p.z], [12.5, 68, 2.45]);
});

test('the correction runs after every physics tick', () => {
    const bot = new EventEmitter();
    bot.entity = { position: new Vec3(0.5, 64, 2.3) };
    installWallGap(bot);
    bot.emit('physicsTick');
    assert.ok(bot.entity.position.z - 0.3 > 2);
});
