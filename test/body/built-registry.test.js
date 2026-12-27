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
