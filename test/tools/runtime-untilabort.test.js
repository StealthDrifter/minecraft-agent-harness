import test from 'node:test';
import assert from 'node:assert/strict';
import { untilAbort } from '../../src/tools/game/runtime.js';

test('untilAbort with an already aborted signal still handles the late rejection of the work', async () => {
    const unhandled = [];
    const onUnhandled = e => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    const c = new AbortController();
    c.abort(new Error('stop'));
    let rejectWork;
    const work = new Promise((_, reject) => (rejectWork = reject));
    await assert.rejects(untilAbort(work, c.signal), /stop/);
    rejectWork(new Error('Digging aborted'));
    await new Promise(r => setTimeout(r, 20));
    process.off('unhandledRejection', onUnhandled);
    assert.deepEqual(unhandled, []);
});
