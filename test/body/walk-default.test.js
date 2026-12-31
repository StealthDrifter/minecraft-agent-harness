import test from 'node:test';
import assert from 'node:assert/strict';
import { walkByDefault } from '../../src/body/bot.js';

test('paths are walked by default; only movements marked pi_sprint may sprint', () => {
    const applied = [];
    const bot = { pathfinder: { movements: { allowSprinting: true }, setMovements: m => applied.push(m) } };
    walkByDefault(bot);
    assert.equal(bot.pathfinder.movements.allowSprinting, false);
    bot.pathfinder.setMovements({ allowSprinting: true });
    bot.pathfinder.setMovements({ allowSprinting: true, pi_sprint: true });
    assert.deepEqual(
        applied.map(m => m.allowSprinting),
        [false, true],
    );
    walkByDefault(bot); // a second call does not wrap again
    bot.pathfinder.setMovements({ allowSprinting: true });
    assert.equal(applied.length, 3);
});
