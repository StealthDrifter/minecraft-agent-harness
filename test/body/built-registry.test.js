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
        inThatArea: 6,
        scatteredElsewhere: 1,
    });
    assert.equal(ada.areaOf('Bram').blocks, 1);
    assert.equal(ada.areaOf('Cleo'), null);
});

test('scattered pillar blocks do not read as one big building', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'built-scatter-')), 'placed.jsonl');
    const ada = createBuiltRegistry(file, { agent: 'Ada' });
    // Run 74: 12 dirt blocks dropped while gathering, a few here and there over a 20x28 area.
    const spots = [
        [12, 67, -22],
        [12, 68, -22],
        [18, 70, -10],
        [25, 69, -3],
        [25, 70, -3],
        [31, 72, 5],
        [20, 68, 2],
        [14, 71, -15],
    ];
    for (const [x, y, z] of spots) ada.add({ x, y, z }, 'dirt');
    const area = ada.areaOf('Ada');
    assert.equal(area.blocks, 8);
    assert.equal(area.inThatArea, 2);
    assert.equal(area.scatteredElsewhere, 6);
    assert.ok(area.size.x <= 2 && area.size.z <= 2, JSON.stringify(area));
});
test('your own area counts blocks per layer, so a short wall layer shows', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'built-')), 'placed-blocks.jsonl');
    const ada = createBuiltRegistry(file, { agent: 'Ada' });
    // A 3x3 ring at y=68, only two blocks at y=69, and a full 3x3 roof at y=70.
    for (let x = 0; x <= 2; x++)
        for (let z = 0; z <= 2; z++) {
            if (x !== 1 || z !== 1) ada.add({ x, y: 68, z }, 'oak_planks');
            ada.add({ x, y: 70, z }, 'oak_planks');
        }
    ada.add({ x: 0, y: 69, z: 0 }, 'oak_planks');
    ada.add({ x: 2, y: 69, z: 2 }, 'oak_planks');
    assert.deepEqual(ada.areaOf('Ada', { layers: true }).blocksPerLayer, { y68: 8, y69: 2, y70: 9 });
    assert.equal(ada.areaOf('Ada').blocksPerLayer, undefined);
});
test('a shared build shows the blocks teammates placed inside your area', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'built-')), 'placed-blocks.jsonl');
    const ada = createBuiltRegistry(file, { agent: 'Ada' });
    const bram = createBuiltRegistry(file, { agent: 'Bram' });
    const cleo = createBuiltRegistry(file, { agent: 'Cleo' });
    // Run 138: a 5x5 floor, 23 cells by Ada and one each by Bram and Cleo; Ada's own count read as 2 missing.
    for (let x = 5; x <= 9; x++)
        for (let z = 5; z <= 9; z++) {
            const who = x === 9 && z === 5 ? cleo : x === 8 && z === 8 ? bram : ada;
            who.add({ x, y: 67, z }, 'cobblestone');
        }
    bram.add({ x: -8, y: 67, z: 9 }, 'crafting_table');
    const area = ada.areaOf('Ada');
    assert.equal(area.blocks, 23);
    assert.deepEqual(area.placedByOthersInThatArea, { Cleo: 1, Bram: 1 });
    assert.equal(bram.areaOf('Bram').placedByOthersInThatArea, undefined, 'none of the others are inside his own');
});
