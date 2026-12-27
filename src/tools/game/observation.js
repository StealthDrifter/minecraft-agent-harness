import { abortError } from './failures.js';
import { DOORISH, doorOpen } from './guards.js';
import { requireFunction } from './runtime.js';

const r1 = n => Math.round(n * 10) / 10;
const position = v => v && { x: r1(v.x), y: r1(v.y), z: r1(v.z) };

// Minecraft ticks are hard to read; say the phase and how long it lasts in real time (20 ticks a second).
export function daylight(t) {
    const tick = ((t % 24000) + 24000) % 24000;
    const phases = [
        [0, 12000, 'day'],
        [12000, 13000, 'sunset'],
        [13000, 23000, 'night'],
        [23000, 24000, 'sunrise'],
    ];
    const [, end, phase] = phases.find(([from, to]) => tick >= from && tick < to);
    const next = { day: 'sunset', sunset: 'night', night: 'sunrise', sunrise: 'day' }[phase];
    const minutes = Math.max(1, Math.round((end - tick) / 20 / 60));
    return `${phase}; ${next} in about ${minutes} min`;
}

function standingOn(bot) {
    const p = bot.entity?.position;
    const b = p && bot.blockAt?.(p.offset(0, -0.5, 0));
    return b && b.name !== 'air' ? b.name : null;
}

export const item = i => i && { name: i.name, count: i.count, slot: i.slot };

export function inventory(bot) {
    return {
        items: bot.inventory.items().map(item),
        heldItem: item(bot.heldItem),
        equipment: bot.inventory.slots.slice(5, 9).map(item),
        offHand: item(bot.inventory.slots[45]),
    };
}

export function createObservation({ bot, perception, world, captureFrame, mailbox, anomalies }) {
    return async ({ image = true, range = 16, block = '', signal } = {}) => {
        if (signal?.aborted) throw abortError('Observation cancelled');
        if (!bot.entity?.position) throw new Error('Player has not spawned.');
        if (!Number.isFinite(range) || range < 1 || range > 64) throw new Error('Observation range must be 1..64.');
        const visibleBlock = requireFunction(perception, 'isBlockVisible');
        const visibleEntity = requireFunction(perception, 'isEntityVisible');
        // Grouped by type: a flat list of the nearest blocks is almost all ground underfoot,
        // which hides the trees, ores and buildings a few blocks away.
        const me = bot.entity.position;
        const groups = new Map();
        for (const b of requireFunction(world, 'getNearestBlocks')(bot, block || null, range, 400)) {
            if (!b || !visibleBlock(bot, b, range)) continue;
            const doorish = DOORISH.test(b.name);
            // A search for one block type lists each one found; a general look groups them.
            const key = doorish || block ? `${b.name}@${b.position}` : b.name;
            const d = Math.round(b.position.offset(0.5, 0.5, 0.5).distanceTo(me) * 10) / 10;
            const g = groups.get(key);
            if (g) g.seen++;
            else
                groups.set(key, {
                    name: b.name,
                    seen: 1,
                    nearest: position(b.position),
                    distance: d,
                    ...(doorish ? { open: doorOpen(b) } : {}),
                });
        }
        const blocks = [...groups.values()].sort((p, q) => p.distance - q.distance).slice(0, 24);
        const entities = Object.values(bot.entities)
            .filter(e => visibleEntity(bot, e, range))
            .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
            .slice(0, 40)
            .map(e => {
                const shown = {
                    id: e.id,
                    name: e.name,
                    username: e.username,
                    position: position(e.position),
                    distance: Math.round(e.position.distanceTo(bot.entity.position) * 10) / 10,
                };
                return anomalies ? anomalies.apply(e, shown) : shown;
            });
        const state = {
            capturedAt: new Date().toISOString(),
            player: bot.username,
            position: position(bot.entity.position),
            yaw: bot.entity.yaw,
            pitch: bot.entity.pitch,
            health: bot.health,
            food: bot.food,
            oxygen: bot.oxygenLevel,
            ...(bot.isSleeping ? { inBed: true } : {}),
            gameMode: bot.game?.gameMode,
            timeOfDay: bot.time?.timeOfDay,
            ...(Number.isFinite(bot.time?.timeOfDay) ? { daylight: daylight(bot.time.timeOfDay) } : {}),
            ...(standingOn(bot) ? { standingOn: standingOn(bot) } : {}),
            raining: bot.isRaining,
            inventory: inventory(bot),
            blocks,
            entities,
            visibility: '360-degree local line-of-sight survey; not a chunk or hidden-entity scan.',
            ...(mailbox ? { messaging: mailbox.summary(), recentPublicChat: mailbox.recentChat() } : {}),
        };
        let frame;
        if (image) {
            if (!captureFrame) state.imageError = 'Fresh first-person camera unavailable.';
            else {
                try {
                    frame = await captureFrame({ signal });
                    if (!frame?.data || !['image/png', 'image/jpeg', 'image/webp'].includes(frame.mimeType))
                        throw new Error('Camera returned no usable image.');
                    const { data, ...metadata } = frame;
                    state.camera = metadata;
                } catch (error) {
                    state.imageError = String(error.message);
                    frame = undefined;
                }
            }
        }
        if (signal?.aborted) throw abortError('Observation cancelled');
        return { state, frame };
    };
}
