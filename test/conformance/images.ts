import type { ImageEngine, ImageSource } from '../../src/images/index.ts';
import { DiscoveryError } from '../../src/errors.ts';
interface Fixture { engine: ImageEngine; lookups: string[]; tripped: string[] }
interface Options { source: ImageSource; engine?(): Fixture; skip?: boolean | string }
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { checkImageCapabilities, imageCapabilities, requireImageCapability } from '../../src/images/index.ts';
import { RunError } from '../../src/run/errors.ts';
import { withTripwires } from './fakes.ts';

const idOf = (reference: string) => 'sha256:' + createHash('sha256').update(reference).digest('hex');
const present = 'example.invalid/lamp:3';
const declares = 'example.invalid/kiln@sha256:' + 'a'.repeat(64);
const absent = 'example.invalid/missing:1';

/**
 * An engine that holds a few local images and can only look one up. `lookups` lists the references
 * it was asked for. Any other use of the engine, such as a pull, a build or a create, is recorded in
 * `tripped` and fails.
 */
export function imageEngine(images: Record<string, string[]> = { [present]: [], [declares]: ['/var/kiln', '/cache'] }): Fixture {
  const lookups: string[] = [];
  const tripped: string[] = [];
  const held = {
    type: 'fake',
    capabilities: () => ['images'],
    async image(reference: string) {
      lookups.push(reference);
      const volumes = images[reference];
      if (!Object.hasOwn(images, reference) || !volumes) {
        throw new RunError('IMAGE_NOT_LOCAL', 'The exact approved image reference must already be available locally.');
      }
      return { id: idOf(reference), volumes: [...volumes] };
    },
  };
  const engine = new Proxy(held, {
    get(target, key): unknown {
      if (Object.hasOwn(target, key) || typeof key === 'symbol' || key === 'then') return Reflect.get(target, key);
      tripped.push(key);
      return () => { throw new Error(`Tripwire: an image source must not call engine.${key}.`); };
    },
  });
  return { engine, lookups, tripped };
}

const buildPlan = {
  capabilities: { containers: [{ id: 'lamp', image: present }, { id: 'kiln', build: { context: 'kiln' } }] },
  workloads: [{ id: 'lamp' }, { id: 'kiln', location: { file: 'compose.yaml', line: 4, column: 3 } }],
};

/**
 * Registers the image port's conformance tests for one source.
 *
 * @param {string} name Shown in test names.
 * @param {object} options
 * @param {object} options.source The source, as registered in src/images/index.ts.
 * @param {() => {engine: object, lookups: string[], tripped: string[]}} [options.engine] A new engine
 *   that holds the suite's images. The default is `imageEngine`.
 */
export function imageConformance(name: string, { source, engine: open = imageEngine, skip = false }: Options): void {
  const reads = !imageCapabilities.some((capability) => source.capabilities.some(item => item === capability));
  void describe(`image conformance: ${name}`, { skip }, () => {
    void it('has a type, a resolve method and only known capabilities', () => {
      assert.match(source.type, /^[a-z][a-z0-9-]{0,31}$/);
      assert.equal(typeof source.resolve, 'function');
      assert.equal(Array.isArray(source.capabilities), true);
      for (const capability of source.capabilities) assert.ok(imageCapabilities.includes(capability), capability);
    });

    void it('resolves a reference to the exact ID the engine holds', async () => {
      const { engine } = open();
      for (const reference of [present, declares]) {
        const image = await source.resolve(reference, engine);
        assert.equal(image.id, idOf(reference), 'the ID is the engine\'s, not a name or a tag');
        assert.deepEqual(image.volumes, reference === declares ? ['/var/kiln', '/cache'] : []);
        assert.deepEqual(await source.resolve(reference, engine), image, 'the same reference gives the same image');
      }
    });

    void it('fails with a coded error for an image that is not local', { skip: !reads && 'the source can fetch an image' }, async () => {
      const { engine, lookups, tripped } = open();
      await assert.rejects(source.resolve(absent, engine), (error) => {
        assert.ok(error instanceof RunError, String(error instanceof Error ? error.stack : error));
        assert.equal(error.code, 'IMAGE_NOT_LOCAL');
        return true;
      });
      // No other tag or reference is tried in its place.
      assert.deepEqual([...new Set(lookups)], [absent]);
      assert.deepEqual(tripped, []);
    });

    void it('never contacts a registry, and changes nothing on the engine', { skip: !reads && 'the source lists pull or build' },
      async () => {
        const { engine, lookups, tripped } = open();
        const touched = await withTripwires(async () => {
          await source.resolve(present, engine);
          await source.resolve(absent, engine).catch(() => {});
        });
        assert.deepEqual(touched, [], 'no network use and no process start');
        assert.deepEqual(tripped, [], 'only the lookup is used: no pull, build, create or remove');
        assert.deepEqual([...new Set(lookups)].sort(), [absent, present].sort());
      });

    void it('provides a pull or a build only when it lists that capability', () => {
      for (const capability of imageCapabilities) {
        assert.ok(capability === 'build' || capability === 'pull');
        const ask = () => requireImageCapability(source, capability, 'kiln', buildPlan.workloads[1]?.location);
        if (source.capabilities.includes(capability)) {
          assert.doesNotThrow(ask);
          continue;
        }
        assert.throws(ask, (error) => {
          assert.ok(error instanceof DiscoveryError);
          assert.equal(error.code, 'PROVIDER_CAPABILITY');
          assert.match(error.message, new RegExp(`"${capability}".*"kiln"`));
          assert.deepEqual(error.location, { file: 'compose.yaml', line: 4, column: 3 });
          return true;
        });
      }
      const builds = () => checkImageCapabilities(buildPlan, source);
      if (source.capabilities.includes('build')) assert.doesNotThrow(builds);
      else assert.throws(builds, { code: 'PROVIDER_CAPABILITY' });
      assert.doesNotThrow(() => checkImageCapabilities({ capabilities: { containers: [...buildPlan.capabilities.containers.slice(0, 1)] } }, source));
    });
  });
}
