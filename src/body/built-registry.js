// Positions of blocks that agents placed, shared by the whole team through one append-only file.
// A placed log or dirt block looks exactly like a natural one, so without this a teammate's
// gather happily chops down someone's log house. Readers pick up new lines lazily on lookup.
import { appendFileSync, existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';

const key = p => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

export function createBuiltRegistry(file, { agent = '' } = {}) {
    const placed = new Map();
    let offset = 0;
    let checkedAt = 0;
    const refresh = () => {
        const now = Date.now();
        if (!file || now - checkedAt < 500) return;
        checkedAt = now;
        if (!existsSync(file)) return;
        const size = statSync(file).size;
        if (size < offset) {
            placed.clear();
            offset = 0;
        }
        if (size === offset) return;
        const fd = openSync(file, 'r');
        try {
            const buf = Buffer.alloc(size - offset);
            readSync(fd, buf, 0, buf.length, offset);
            const text = buf.toString('utf8');
            const end = text.lastIndexOf('\n') + 1;
            offset += Buffer.byteLength(text.slice(0, end));
            for (const line of text.slice(0, end).split('\n')) {
                if (!line) continue;
                try {
                    const e = JSON.parse(line);
                    if (e.removed) placed.delete(e.at);
                    else placed.set(e.at, e.by ?? '');
                } catch {
                    // A malformed line is skipped.
                }
            }
        } finally {
            closeSync(fd);
        }
    };
    const write = entry => {
        if (!file) return;
        appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
        checkedAt = 0;
    };
    return {
        add(position, block) {
            const at = key(position);
            placed.set(at, agent);
            write({ at, block, by: agent });
        },
        remove(position) {
            const at = key(position);
            if (!placed.has(at)) return;
            placed.delete(at);
            write({ at, removed: true, by: agent });
        },
        has(position) {
            refresh();
            return placed.has(key(position));
        },
        builder(position) {
            refresh();
            return placed.get(key(position)) ?? null;
        },
    };
}
