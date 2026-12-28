// What a player's hands do when a mob hits them before they have thought it through: swing back at a
// fair fight, run from one they are losing (low health, outnumbered, or bare-handed against a group).
export const WEAPON = /_(sword|axe)$/;

export function reflexChoice({ health, hostilesNear, armed }) {
    if (!(health > 8)) return 'flee';
    if (hostilesNear >= 3) return 'flee';
    // Bare hands take ~20 swings to kill a zombie; only worth it alone and healthy.
    if (!armed && (hostilesNear >= 2 || health <= 14)) return 'flee';
    return 'fight';
}

// Health at which a reflex fight already under way breaks off and runs.
export const breakOffHealth = armed => (armed ? 6 : 10);
