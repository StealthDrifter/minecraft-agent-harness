// Holes in the outer walls of something an agent built, as a player would see them at a glance.
// Looks at the outer ring of the build's bounding box, layer by layer. A layer counts as a wall
// once most of its ring is filled (by anyone's blocks or the ground); the empty cells left in such
// a layer are reported as openings. A doorway with a door in it is not an opening; an empty one is.

const DOOR = /_door$/;

export function ringOpenings(area, blockAt, { minFilled = 0.7, max = 8 } = {}) {
    if (!area?.from || !area?.to) return null;
    const from = { ...area.from },
        to = { ...area.to };
    if (to.y - from.y > 15) return null;
    // A stray block just outside the walls stretches the box onto open ground; drop any side that is
    // mostly empty from bottom to top, so the ring sits on the walls themselves.
    const solidAt = (x, y, z) => {
        const b = blockAt(x, y, z);
        return Boolean(b && (b.boundingBox === 'block' || DOOR.test(b.name)));
    };
    const sideFill = cells => {
        let n = 0,
            of = 0;
        for (let y = from.y; y <= to.y; y++)
            for (const [x, z] of cells) {
                of++;
                if (solidAt(x, y, z)) n++;
            }
        return of ? n / of : 0;
    };
    const span = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
    const sides = [
        { box: from, axis: 'x', step: 1, cells: () => span(from.z, to.z).map(z => [from.x, z]) },
        { box: to, axis: 'x', step: -1, cells: () => span(from.z, to.z).map(z => [to.x, z]) },
        { box: from, axis: 'z', step: 1, cells: () => span(from.x, to.x).map(x => [x, from.z]) },
        { box: to, axis: 'z', step: -1, cells: () => span(from.x, to.x).map(x => [x, to.z]) },
    ];
    for (let changed = true; changed;) {
        changed = false;
        for (const s of sides)
            if (to[s.axis] - from[s.axis] >= 3 && sideFill(s.cells()) < 0.35) {
                s.box[s.axis] += s.step;
                changed = true;
            }
    }
    if (to.x - from.x < 2 || to.z - from.z < 2) return null;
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
