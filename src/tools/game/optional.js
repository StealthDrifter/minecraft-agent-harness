// Tools that are off unless a config lists them in optionalTools:
// - macros that bundle many actions into one call (place_box, shelter), so by default agents build
//   and survive with the basic actions;
// - raw inventory-window and hand controls (view_window, click_slot, close_window, select_hotbar,
//   use_item). deposit, withdraw, craft, smelt, equip and eat cover what agents use them for, and
//   in ten test runs (about 1,500 calls) none was ever called, while their schemas sit in every prompt;
// - move and look: keys and turning relative to a facing the agent cannot perceive. In run 42 an agent
//   whose go_to failed spent 12 calls holding left/back keys in circles; go_to covers travel.
export const OPTIONAL_TOOLS = [
    'move',
    'look',
    'place_box',
    'shelter',
    'view_window',
    'click_slot',
    'close_window',
    'select_hotbar',
    'use_item',
];
