import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBuiltRegistry } from '../../src/body/built-registry.js';

test('a block one agent places is known to teammates sharing the file until it is dug', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'built-')), 'placed-blocks.jsonl');
    const bram = createBuiltRegistry(file, { agent: 'Bram' });
    const cleo = createBuiltRegistry(file, { agent: 'Cleo' });
    bram.add({ x: 29.4, y: 67, z: 4.9 }, 'oak_log');
    assert.equal(cleo.has({ x: 29, y: 67, z: 4 }), true);
    assert.equal(cleo.builder({ x: 29, y: 67, z: 4 }), 'Bram');
    assert.equal(cleo.has({ x: 30, y: 67, z: 4 }), false);
    await new Promise(r => setTimeout(r, 550));
    bram.remove({ x: 29, y: 67, z: 4 });
    await new Promise(r => setTimeout(r, 550));
    assert.equal(cleo.has({ x: 29, y: 67, z: 4 }), false);
});

test('areaOf gives a builder block count and the extent of their main cluster', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'built-area-'));
    const file = path.join(dir, 'placed.jsonl');
    const ada = createBuiltRegistry(file, { agent: 'Ada' });
    const bram = createBuiltRegistry(file, { agent: 'Bram' });
    for (let x = 0; x <= 4; x++) ada.add({ x, y: 64, z: 10 }, 'oak_planks');
    ada.add({ x: 2, y: 65, z: 12 }, 'oak_planks');
    ada.add({ x: 90, y: 64, z: 90 }, 'crafting_table'); // stray, far off
    bram.add({ x: 20, y: 64, z: 20 }, 'cobblestone');
    const area = bram.areaOf('Ada');
    assert.deepEqual(area, {
        blocks: 7,
        from: { x: 0, y: 64, z: 10 },
        to: { x: 4, y: 65, z: 12 },
        size: { x: 5, y: 2, z: 3 },
    });
    assert.equal(ada.areaOf('Bram').blocks, 1);
    assert.equal(ada.areaOf('Cleo'), null);
});
