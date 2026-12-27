const codes = new Set([
    'validation',
    'cancellation',
    'timeout',
    'not_visible_or_range',
    'occupied_target',
    'missing_item',
    'missing_support',
    'action_failed',
    'code_error',
    'inner_tool_failed',
    'stuck',
    'drop_ahead',
    'would_fall',
    'too_large',
    'too_far',
    'nothing_broken',
    'unknown',
    'out_of_reach',
    'occluded',
    'blocked',
    'no_support',
    'placement_unconfirmed',
    'no_stand_spot',
    'no_path',
    'approach_failed',
    'not_found',
    'no_progress',
]);

const failures = new WeakMap();

export const failureFacts = new WeakMap();

export function withFailureFacts(value, facts) {
    failureFacts.set(value, facts);
    return value;
}

export const failWith = (code, message, facts) => withFailureFacts(withFailureCode(new Error(message), code), facts);

export function withFailureCode(value, code) {
    failures.set(value, codes.has(code) ? code : 'unknown');
    return value;
}

export function failureCode(value, signal) {
    if (signal?.aborted) return 'cancellation';
    const code = failures.get(value);
    if (codes.has(code)) return code;
    if (value?.name === 'AbortError') return 'cancellation';
    if (value?.name === 'TimeoutError') return 'timeout';
    return 'unknown';
}

export const abortError = message => Object.assign(new Error(message), { name: 'AbortError' });

// "Unknown item sticks." helps nobody; name the real items it most likely meant. Plural "s" dropped,
// then names sharing words, the last word (the kind of thing: pickaxe, planks) counting most.
// Registry order puts basic variants first (wooden before stone before iron), which breaks ties.
export function unknownName(registry, kind, wanted) {
    const table = kind === 'block' ? registry?.blocksByName : registry?.itemsByName;
    const base = `Unknown ${kind} ${wanted}.`;
    if (!table || typeof wanted !== 'string') return base;
    const w = wanted
        .toLowerCase()
        .replace(/^minecraft:/, '')
        .replace(/\s+/g, '_');
    const exact = [w, w.replace(/e?s$/, ''), w.replace(/s$/, '')].find(n => n !== wanted && table[n]);
    if (exact) return `${base} Did you mean ${exact}?`;
    const stem = x => x.replace(/s$/, '');
    const words = w.split('_').filter(Boolean).map(stem);
    const head = words[words.length - 1];
    const same = (x, part) => x === part || (x.length >= 4 && part.startsWith(x));
    const scored = [];
    for (const [n, def] of Object.entries(table)) {
        const parts = n.split('_').map(stem);
        let score = 0;
        for (const x of words) if (parts.some(part => same(x, part))) score += x === head ? 3 : 1;
        if (same(head, parts[parts.length - 1])) score += 1;
        if (score >= 3) scored.push([score, parts.length, def?.id ?? 0, n]);
    }
    scored.sort((p, q) => q[0] - p[0] || p[1] - q[1] || p[2] - q[2]);
    const names = scored.slice(0, 4).map(s => s[3]);
    return names.length ? `${base} Similar names: ${names.join(', ')}.` : base;
}
