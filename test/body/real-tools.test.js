import test from 'node:test';
import assert from 'node:assert/strict';
import { onlyRealTools } from '../../src/body/bot.js';

const block = name => ({
    name,
    // dirt digs as fast by hand as with anything; stone digs faster with a pickaxe
    digTime: type => (name === 'stone' && type === 2 ? 400 : 1000),
});

test('bestHarvestTool keeps real tools and drops items that dig no faster than a hand', () => {
    const planks = { name: 'oak_planks', type: 1 },
        pick = { name: 'wooden_pickaxe', type: 2 };
    const bot = {
        entity: {},
        pathfinder: { bestHarvestTool: b => (b.name === 'stone' ? pick : planks) },
    };
    onlyRealTools(bot);
    assert.equal(bot.pathfinder.bestHarvestTool(block('dirt')), null);
    assert.equal(bot.pathfinder.bestHarvestTool(block('stone')), pick);
    onlyRealTools(bot); // installing twice does not wrap twice
    assert.equal(bot.pathfinder.bestHarvestTool(block('stone')), pick);
});
