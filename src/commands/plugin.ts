import { reporting } from './result.ts';
import type { Action } from './dispatch.ts';
import { failures, text } from './options.ts';

const store = '[--plugin-store <directory>]';

// Only the machine installs a plug-in. A repo names one in its overlay and never adds it.
export const pluginCommands: Action[] = [reporting({
  type: 'plugin',
  usage: [`plugin add <directory> ${store}`, `plugin ls ${store}`, `plugin remove <name> ${store}`, `plugin test <name> ${store}`],
  options: { 'plugin-store': text },
  positionals: { min: 1, max: 2 },
  actions: ['add', 'ls', 'remove', 'test'],
  validate: (_values, [action, target]) => (action === 'ls') === (target === undefined),
  async execute({ values: { 'plugin-store': path }, positionals: [action, target] }) {
    const { addPlugin, conformancePassed, listPlugins, removePlugin, storeVersion: version } = await import('../plugins/store.ts');
    if (action !== 'ls' && !target) throw new TypeError('Expected a plugin name or directory.');
    switch (action ?? '') {
      case 'add':
        return { version, added: await addPlugin(path, target ?? '') };
      case 'ls':
        // `tested` says whether plugin test passed for these files, which makes the plug-in selectable.
        return {
          version,
          plugins: await Promise.all((await listPlugins(path))
            .map(async (plugin) => ({ ...plugin, tested: await conformancePassed(path, plugin) }))),
        };
      case 'remove':
        return { version, removed: await removePlugin(path, target ?? '') };
      case 'test': {
        const { testPlugin } = await import('../plugins/check.ts');
        return testPlugin(path, target ?? '');
      }
      default: throw new TypeError('Expected a plugin action.');
    }
  },
  exitCode: result => 'checks' in result && result.checks.some(item => item.status === 'failed') ? 1 : 0,
  failure: failures.plugin,
})];
