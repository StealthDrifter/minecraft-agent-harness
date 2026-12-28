// The server refuses to put a solid block where a player or mob stands. Entities that do not
// block placement (dropped items, orbs, arrows) are ignored.
const PASS_THROUGH = new Set(['item', 'experience_orb', 'arrow', 'spectral_arrow', 'trident', 'snowball', 'egg']);

export function bodiesIn(active, cell) {
    const found = [];
    const self = active.entity;
    for (const e of [self, ...Object.values(active.entities ?? {}).filter(e => e !== self)]) {
        if (!e?.position || PASS_THROUGH.has(e.name)) continue;
        const w = (e.width ?? 0.6) / 2 - 0.001,
            h = e.height ?? 1.8;
        const p = e.position;
        if (
            p.x + w > cell.x &&
            p.x - w < cell.x + 1 &&
            p.z + w > cell.z &&
            p.z - w < cell.z + 1 &&
            p.y + h > cell.y &&
            p.y < cell.y + 1
        )
            found.push(e === self ? 'you' : (e.username ?? e.displayName ?? e.name ?? 'an entity'));
    }
    return [...new Set(found)];
}
