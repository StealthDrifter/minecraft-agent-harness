// The agent's own short task list. The harness only stores it and shows it back in every
// observation (and to teammates as the step in progress); the agent writes and updates it.
const MAX_STEPS = 8;

export function createPlanTool({ set }) {
    return {
        name: 'set_plan',
        label: 'set plan',
        description:
            'Write or update your own short task list (up to 8 steps, in order). It is shown back to you in every observation as myPlan, and teammates see the step you are on. Mark a step done when it is finished; call again with a new list when the plan changes.',
        parameters: {
            type: 'object',
            properties: {
                steps: {
                    type: 'array',
                    minItems: 1,
                    maxItems: MAX_STEPS,
                    items: {
                        type: 'object',
                        properties: {
                            task: { type: 'string', minLength: 1, maxLength: 120 },
                            done: { type: 'boolean' },
                        },
                        required: ['task', 'done'],
                        additionalProperties: false,
                    },
                },
            },
            required: ['steps'],
            additionalProperties: false,
        },
        execute: async (_id, args) => {
            const steps = Array.isArray(args?.steps) ? args.steps : [];
            if (!steps.length || steps.length > MAX_STEPS) throw new Error(`Give 1 to ${MAX_STEPS} steps.`);
            const clean = steps.map(s => ({
                task: String(s?.task ?? '')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 120),
                done: s?.done === true,
            }));
            if (clean.some(s => !s.task)) throw new Error('Every step needs a task.');
            set(clean);
            const next = clean.find(s => !s.done);
            const result = { saved: true, steps: clean.length, done: clean.filter(s => s.done).length };
            if (next) result.current = next.task;
            else result.allDone = true;
            return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
        },
    };
}

export function currentStep(plan) {
    return Array.isArray(plan) ? (plan.find(s => !s.done)?.task ?? null) : null;
}
