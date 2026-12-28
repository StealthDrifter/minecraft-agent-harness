// Tools that are off unless a config lists them in optionalTools:
// - macros that bundle many actions into one call (place_box, shelter), so by default agents build
//   and survive with the basic actions;
// - raw inventory-window and hand controls (view_window, click_slot, close_window, select_hotbar,
//   use_item). deposit, withdraw, craft, smelt, equip and eat cover what agents use them for, and
//   in ten test runs (about 1,500 calls) none was ever called, while their schemas sit in every prompt.
export const OPTIONAL_TOOLS = [
    'place_box',
    'shelter',
    'view_window',
    'click_slot',
    'close_window',
    'select_hotbar',
    'use_item',
];
