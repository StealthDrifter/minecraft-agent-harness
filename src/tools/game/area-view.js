// Top-down slices of the blocks around a spot, one character per block, limited to what is in
// line of sight (like everything else the agent perceives). Builders see a wall, a gap or a
// missing roof cell as shape instead of reconstructing it from coordinates.
const AIR = new Set(['air', 'cave_air', 'void_air']);
const SYMBOLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#%&*+=';
export const AREA_LIMITS = { span: 24, layers: 6 };

export function areaView(bot, seen, a = {}) {
    const me = bot.entity.position;
    const fx = Math.floor(me.x),
        fy = Math.floor(me.y + 0.01),
        fz = Math.floor(me.z);
    const x1 = Math.min(a.x1 ?? fx - 6, a.x2 ?? fx + 6),
        x2 = Math.max(a.x1 ?? fx - 6, a.x2 ?? fx + 6);
    const z1 = Math.min(a.z1 ?? fz - 6, a.z2 ?? fz + 6),
        z2 = Math.max(a.z1 ?? fz - 6, a.z2 ?? fz + 6);
    const layers = a.layers ?? 4;
    const y0 = a.y ?? fy - 1;
    if (x2 - x1 + 1 > AREA_LIMITS.span || z2 - z1 + 1 > AREA_LIMITS.span)
        throw new Error(`The area may be at most ${AREA_LIMITS.span} blocks along x and along z.`);
    const codes = new Map();
    const counts = new Map();
    const grid = [];
    for (let y = y0 + layers - 1; y >= y0; y--) {
        const rows = [];
        for (let z = z1; z <= z2; z++) {
            const cells = [];
            for (let x = x1; x <= x2; x++) {
                const b = bot.blockAt(me.offset(x - me.x, y - me.y, z - me.z));
                if (x === fx && z === fz && (y === fy || y === fy + 1)) cells.push({ c: '@' });
                else if (!b || !seen(b)) cells.push({ c: '?' });
                else if (AIR.has(b.name)) cells.push({ c: '.' });
                else {
                    counts.set(b.name, (counts.get(b.name) ?? 0) + 1);
                    cells.push({ name: b.name });
                }
            }
            rows.push(cells);
        }
        grid.push({ y, rows });
    }
    // Most common blocks get the first letters; a legend maps each letter back to its block.
    [...counts.entries()]
        .sort((p, q) => q[1] - p[1] || p[0].localeCompare(q[0]))
        .forEach(([n], i) => codes.set(n, SYMBOLS[i] ?? '$'));
    const legend = { '.': 'air', '?': 'not in your line of sight', '@': 'you' };
    const unseen = grid.every(({ rows }) => rows.every(cells => cells.every(c => c.c === '?' || c.c === '@')));
    for (const [n, c] of codes) legend[c] = c === '$' ? 'other block' : n;
    return {
        area: { x: [x1, x2], z: [z1, z2], y: [y0, y0 + layers - 1] },
        reading:
            'One grid per height, highest first. In each grid, row = z from ' +
            `${z1} (top, north) to ${z2} (bottom, south); column = x from ${x1} (left, west) to ${x2} (right, east).`,
        layers: grid.map(({ y, rows }) => ({
            y,
            rows: rows.map((cells, i) => `z=${z1 + i} ${cells.map(c => c.c ?? codes.get(c.name)).join('')}`),
        })),
        legend,
        ...(unseen
            ? {
                  note: `None of that area is in your line of sight from ${fx},${fy},${fz} (walls, a roof or terrain are in the way). Look from a spot with a view of it, for example from outside or from above.`,
              }
            : {}),
    };
}
