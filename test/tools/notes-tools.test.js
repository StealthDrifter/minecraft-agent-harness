import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createNotesTools } from '../../src/tools/notes-tools.js';

const call = async (tool, args) => {
    try {
        return (await tool.execute('id', args)).details;
    } catch (error) {
        return { error: error.message };
    }
};

test('my_notes writes, appends and reads back one fixed file, within its size limit', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'notes-'));
    const [notes, ...rest] = createNotesTools({ file: path.join(dir, 'Ada', 'notes.md') });
    assert.equal(rest.length, 0, 'no reference tool without referenceDir');
    assert.equal((await call(notes, { action: 'read' })).notes, '');
    await call(notes, { action: 'write', text: 'house at 4,70,-4' });
    await call(notes, { action: 'append', text: 'chest at 6,70,-2' });
    assert.equal((await call(notes, { action: 'read' })).notes, 'house at 4,70,-4\nchest at 6,70,-2');
    assert.match((await call(notes, { action: 'append', text: 'x'.repeat(8000) })).error, /limit is 8000/);
    assert.match((await call(notes, { action: 'write' })).error, /need text/);
});

test('read_reference lists and reads only top-level documents by exact name', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ref-'));
    writeFileSync(path.join(dir, 'houses.md'), '# Houses');
    writeFileSync(path.join(dir, 'secret.json'), '{}');
    mkdirSync(path.join(dir, 'sub'));
    writeFileSync(path.join(dir, 'sub', 'deep.md'), 'deep');
    const tools = createNotesTools({ file: path.join(dir, 'n.md'), referenceDir: dir });
    const ref = tools.find(t => t.name === 'read_reference');
    assert.deepEqual((await call(ref, {})).documents, [{ name: 'houses.md', chars: 8 }]);
    assert.equal((await call(ref, { name: 'houses.md' })).text, '# Houses');
    for (const name of ['secret.json', 'sub/deep.md', '../n.md', '/etc/passwd'])
        assert.match((await call(ref, { name })).error, /No document named/);
});
