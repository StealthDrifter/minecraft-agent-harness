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
        // Where one builder's blocks are: the extent of their largest connected group (blocks within 2 of
        // each other), with the count of blocks elsewhere. Scaffold and pillar blocks dropped while walking
        // or gathering would otherwise stretch the extent into what reads as a huge building.
        areaOf(who, { layers = false } = {}) {
            refresh();
            const pts = [];
            for (const [at, by] of placed) if (by === who) pts.push(at.split(',').map(Number));
            if (!pts.length) return null;
            const seen = new Array(pts.length).fill(false);
            let main = [];
            for (let i = 0; i < pts.length; i++) {
                if (seen[i]) continue;
                const group = [i];
                seen[i] = true;
                for (let g = 0; g < group.length; g++) {
                    const a = pts[group[g]];
                    for (let j = 0; j < pts.length; j++)
                        if (!seen[j] && Math.max(...[0, 1, 2].map(k => Math.abs(pts[j][k] - a[k]))) <= 2) {
                            seen[j] = true;
                            group.push(j);
                        }
                }
                if (group.length > main.length) main = group;
            }
            const m = main.map(i => pts[i]);
            const span = i => [Math.min(...m.map(p => p[i])), Math.max(...m.map(p => p[i]))];
            const [x, y, z] = [span(0), span(1), span(2)];
            // Blocks teammates placed inside the same extent: a shared build counted from one builder's
            // blocks alone looks unfinished when others filled the rest.
            const others = {};
            for (const [at, by] of placed) {
                if (by === who) continue;
                const [px, py, pz] = at.split(',').map(Number);
                if (px >= x[0] && px <= x[1] && py >= y[0] && py <= y[1] && pz >= z[0] && pz <= z[1])
                    others[by || 'unknown'] = (others[by || 'unknown'] ?? 0) + 1;
            }
            return {
                blocks: pts.length,
                from: { x: x[0], y: y[0], z: z[0] },
                to: { x: x[1], y: y[1], z: z[1] },
                size: { x: x[1] - x[0] + 1, y: y[1] - y[0] + 1, z: z[1] - z[0] + 1 },
                ...(m.length < pts.length ? { inThatArea: m.length, scatteredElsewhere: pts.length - m.length } : {}),
                ...(Object.keys(others).length ? { placedByOthersInThatArea: others } : {}),
                // How many of those blocks sit at each height, so a builder can see a layer that is short.
                ...(layers && y[1] - y[0] < 16
                    ? {
                          blocksPerLayer: Object.fromEntries(
                              Array.from({ length: y[1] - y[0] + 1 }, (_, i) => [
                                  `y${y[0] + i}`,
                                  m.filter(p => p[1] === y[0] + i).length,
                              ]),
                          ),
                      }
                    : {}),
            };
        },
    };
}
