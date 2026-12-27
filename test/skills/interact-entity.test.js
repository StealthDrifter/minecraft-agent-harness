import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { interactEntity } from '../../src/skills/survival.js';

const bot = entities => ({
    game: { gameMode: 'survival' },
    modes: { isOn: () => false },
    entity: { position: new Vec3(0, 64, 0), eyeHeight: 1.62 },
    entities,
});

test('interacting with a dropped item explains that items are picked up by walking onto them', async () => {
    const b = bot({
        7: { id: 7, name: 'item', position: new Vec3(6, 64, 0), getDroppedItem: () => ({ name: 'cobblestone' }) },
    });
    await assert.rejects(interactEntity(b, 7), /dropped cobblestone lying at 6,64,0, 6 blocks away.*walking onto them/);
});

test('interacting with a missing entity says it is gone', async () => {
    await assert.rejects(interactEntity(bot({}), 9), /No entity 9 here/);
});
