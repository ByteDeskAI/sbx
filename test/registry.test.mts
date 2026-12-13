import assert from 'node:assert/strict';
import test from 'node:test';
import { createRegistry, type Catalog, type Provider } from '../src/providers/registry.ts';
import { createCommandRegistry } from '../src/commands/registry.ts';

interface Fixture extends Provider {
  read(key: string): string;
}
function consume(scope: Catalog<Fixture>): string {
  return scope.get('source').read('project');
}

void test('a replacement strategy is scoped to one operation', () => {
  const sources = createRegistry<Fixture>('source', ['read']);
  sources.register({ type: 'source', read: key => key });
  const first = sources.snapshot();
  const alternate = { type: 'source', read: (key: string): string => key.toUpperCase() };
  const second = sources.snapshot([alternate]);
  sources.register({ type: 'later', read: key => key });
  assert.equal(consume(first), 'project');
  assert.equal(consume(second), 'PROJECT');
  assert.equal(consume(sources), 'project');
  assert.equal(second.has('later'), false);
  assert.equal(Object.isFrozen(second.get('source')), true);
  assert.throws(() => sources.snapshot([alternate, alternate]), { code: 'PROVIDER_CONFLICT' });
});

void test('command lookup and help use the same immutable registration order', () => {
  const registry = createCommandRegistry<string, number>();
  const usage = ['count'];
  registry.register({ type: 'count', usage, options: {}, execute: input => input.length });
  const commands = registry.snapshot();
  usage.push('unregistered');
  registry.register({ type: 'later', usage: ['later'], options: {}, execute: () => 0 });
  assert.deepEqual(commands.types(), ['count']);
  assert.deepEqual(commands.list()[0]?.usage, ['count']);
  assert.equal(commands.get('count').execute('sbx'), 3);
});
