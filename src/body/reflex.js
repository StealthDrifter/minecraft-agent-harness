// What a player's hands do when a mob hits them before they have thought it through: swing back at a
// fair fight, run from one they are losing (low health, outnumbered, or bare-handed against a group).
export const WEAPON = /_(sword|axe)$/;
// Mobs that hurt you from a distance; being shot is a reason to get out of sight, not to swing.
export const RANGED = /^(skeleton|stray|bogged|pillager|witch|blaze|ghast|breeze)$/;

export function reflexChoice({ health, hostilesNear, armed, ranged = false }) {
    if (ranged) return 'flee';
    if (!(health > 8)) return 'flee';
    if (hostilesNear >= 3) return 'flee';
    // Bare hands take ~20 swings to kill a zombie; only worth it alone and healthy.
    if (!armed && (hostilesNear >= 2 || health <= 14)) return 'flee';
    return 'fight';
}

// Health at which a reflex fight already under way breaks off and runs.
export const breakOffHealth = armed => (armed ? 6 : 10);

// Where a reflex run left the agent, as flee measured it, for the note the model reads afterwards.
export const fleeOutcome = r =>
    Number.isFinite(r?.distanceNow)
        ? `; after the run you were ${Math.round(r.distanceNow)} blocks from it${r.safe === false ? ', short of the distance flee aims for' : ''}`
        : '';
