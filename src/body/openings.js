// Holes in the outer walls of something an agent built, as a player would see them at a glance.
// Looks at the outer ring of the build's bounding box, layer by layer. A layer counts as a wall
// once most of its ring is filled (by anyone's blocks or the ground); the empty cells left in such
// a layer are reported as openings. A doorway with a door in it is not an opening; an empty one is.

const DOOR = /_door$/;

export function ringOpenings(area, blockAt, { minFilled = 0.7, max = 8 } = {}) {
    if (!area?.from || !area?.to) return null;
    const { from, to } = area;
    if (to.x - from.x < 2 || to.z - from.z < 2 || to.y - from.y > 15) return null;
    const ring = [];
    for (let x = from.x; x <= to.x; x++)
        for (let z = from.z; z <= to.z; z++)
            if (x === from.x || x === to.x || z === from.z || z === to.z) ring.push([x, z]);
    const openings = [];
    let wallLayers = 0;
    for (let y = from.y; y <= to.y; y++) {
        const empty = [];
        for (const [x, z] of ring) {
            const b = blockAt(x, y, z);
            if (!b) continue;
            if (b.boundingBox === 'block' || DOOR.test(b.name)) continue;
            empty.push({ x, y, z });
        }
        if (empty.length && 1 - empty.length / ring.length >= minFilled) {
            wallLayers++;
            openings.push(...empty);
        } else if (!empty.length) wallLayers++;
    }
    if (!wallLayers) return null;
    return {
        openingsInOuterWalls: openings.length,
        ...(openings.length ? { openings: openings.slice(0, max) } : {}),
    };
}
