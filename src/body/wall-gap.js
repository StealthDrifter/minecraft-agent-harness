// prismarine-physics stores the player as a centre point and rebuilds its box as centre ± 0.3.
// Pressed flush against a wall, the centre lands on e.g. z = 2.3, and 2.3 - 0.3 is
// 1.9999999999999998 in floating point: the box now overlaps the wall block by one ulp. The client
// does not mind, but the server treats every later move as a move into that block and teleports the
// player back, so it hangs where it stood (in r104 an agent spent 7 minutes mid-jump at y+0.42, and a
// probe on the same spot got 619 teleports and never moved). After each physics tick, move a box
// edge that sits on a block boundary 1e-6 back into the player's own cell, far below any movement
// check the server makes.
const HALF_WIDTH = 0.3;
const ON_BOUNDARY = 1e-7;
const MARGIN = 1e-6;

export function clearWallOverlap(position) {
    let moved = false;
    for (const k of ['x', 'z']) {
        const lo = position[k] - HALF_WIDTH,
            hi = position[k] + HALF_WIDTH;
        if (Math.abs(lo - Math.round(lo)) < ON_BOUNDARY) {
            position[k] = Math.round(lo) + HALF_WIDTH + MARGIN;
            moved = true;
        } else if (Math.abs(hi - Math.round(hi)) < ON_BOUNDARY) {
            position[k] = Math.round(hi) - HALF_WIDTH - MARGIN;
            moved = true;
        }
    }
    return moved;
}

export function installWallGap(bot) {
    // physicsTick fires after the tick's movement is applied and before the position is sent.
    bot.on('physicsTick', () => {
        if (bot.entity?.position) clearWallOverlap(bot.entity.position);
    });
}
