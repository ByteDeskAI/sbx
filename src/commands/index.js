import { detectCommands } from './detect.js';
import { planCommands } from './plan.js';
import { pluginCommands } from './plugin.js';
import { recipeCommands } from './recipes.js';
import { createCommandRegistry } from './registry.js';
import { runCommands } from './run.js';
import { spiCommands } from './spi.js';
import { trustCommands } from './trust.js';
import { wiringCommands } from './wiring.js';

export { dispatch, usageText } from './dispatch.js';
export { failures, flag, list, text } from './options.js';
export { createCommandRegistry } from './registry.js';

// Help lists the commands in this order.
export const builtinCommands = [
  ...planCommands, ...trustCommands, ...runCommands, ...recipeCommands, ...wiringCommands, ...detectCommands, ...pluginCommands,
  ...spiCommands,
];

export const commands = createCommandRegistry();
for (const command of builtinCommands) commands.register(command);
