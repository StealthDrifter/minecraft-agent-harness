import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlanTool, currentStep } from '../../src/tools/plan-tool.js';

test('set_plan stores the cleaned list and reports the step in progress', async () => {
    let saved = null;
    const tool = createPlanTool({ set: steps => (saved = steps) });
    const r = await tool.execute('id', {
        steps: [
            { task: 'collect  32 logs', done: true },
            { task: 'build house walls', done: false },
        ],
    });
    assert.deepEqual(saved, [
        { task: 'collect 32 logs', done: true },
        { task: 'build house walls', done: false },
    ]);
    assert.equal(r.details.current, 'build house walls');
    assert.equal(currentStep(saved), 'build house walls');
    const all = await tool.execute('id', { steps: [{ task: 'done thing', done: true }] });
    assert.equal(all.details.allDone, true);
    await assert.rejects(tool.execute('id', { steps: [] }));
    await assert.rejects(tool.execute('id', { steps: [{ task: ' ', done: false }] }));
});
