import type { Options, PluginProvider } from './provider.ts';
import type { Settings } from './methods.ts';
import type { SourceLocation } from '../errors.ts';

type Capability = 'build' | 'pull';
interface ImageWorkload {
  id: string;
  location: SourceLocation;
  imageSource: { source: string; capability?: Capability };
}
interface ImageOptions {
  plugins?: Options;
  grants?: readonly object[];
  root: string;
  instances?: Readonly<Record<string, { type: string; options: Settings }>>;
  signal?: AbortSignal;
  limits?: { resolveMs?: number; buildMs?: number; pullMs?: number };
}
interface LocalImage { id: string; volumes: readonly string[] }
interface ImageEngine { image(reference: string): Promise<LocalImage> }
interface Source {
  type: string;
  capabilities: Capability[];
  plugin: PluginProvider<'image'>['plugin'];
  resolve(reference: string, engine: ImageEngine): Promise<LocalImage>;
}
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { commandName } from '../branding.ts';
import { DiscoveryError } from '../errors.ts';
import { isWithin } from '../files.ts';
import { snapshotContext } from '../images/context.js';
import { RunError } from '../run/errors.ts';
import { imageSourceRow } from '../trust/capabilities.js';
import { deny, digest } from '../trust/identity.js';
import { selectPlugin } from './provider.ts';

// A pull or a build is slow work, so these calls wait far longer than a plug-in's other answers.
export const imageLimits = Object.freeze({ resolveMs: 60_000, pullMs: 10 * 60_000, buildMs: 20 * 60_000 });

/**
 * The image port, filled by an installed image plug-in for one workload. The plug-in names an image
 * ID and may pull or build to get there. Every decision stays here:
 * - a pull or a build runs only when the grant holds its row: this plug-in at this hash, this
 *   capability, network access and, for a build, this exact context;
 * - the context is a private copy the core makes, checked against the approved digest first;
 * - the plug-in's options come from machine or private settings, and none may point into the tree;
 * - the ID it returns is looked up on the run's engine, and an ID the engine does not hold is refused.
 *   The volumes come from the engine, never from the plug-in.
 *
 * @param {object} workload A planned container with `imageSource`.
 * @param {{plugins: object, grants: object[], root: string, instances?: object, signal?: AbortSignal, limits?: object}} options
 *   `grants` holds the `imageSource` rows of the grant. `instances` holds the machine's provider instances by name.
 */
export async function pluginImageSource(workload: ImageWorkload, { plugins, grants = [], root, instances = {}, signal, limits: overrides }: ImageOptions): Promise<Source> {
  const { id, location, imageSource: planned } = workload;
  const { source: name, capability } = planned;
  const limits = { ...imageLimits, ...overrides };
  const provider = await selectPlugin('image', name, { ...plugins, ...(signal && { signal }), location });
  const settings = instances[name]?.type === name ? instances[name].options : {};
  return {
    type: name, capabilities: capability ? [capability] : [], plugin: provider.plugin,
    async resolve(reference, engine) {
      if (Object.values(settings).some((value) => typeof value === 'string' && isAbsolute(value) && isWithin(root, value))) {
        throw new RunError('IMAGE_SETTINGS', `An option of the image source "${name}" points into the tree. Use a path outside it.`);
      }
      let scratch;
      let session;
      try {
        let context;
        if (capability === 'build') {
          scratch = await mkdtemp(join(tmpdir(), `${commandName}-context-`));
          const directory = join(scratch, 'context');
          await mkdir(directory, { mode: 0o700 });
          context = { directory, ...await snapshotContext(root, directory) };
        }
        if (capability) {
          const row = digest(imageSourceRow(id, { ...planned, ...provider.plugin, source: name, capability, context }));
          if (!grants.some((granted) => digest(granted) === row)) {
            deny('TRUST_IMAGE_SOURCE', `The ${capability} by the image source "${name}" is outside the approved grant. ` +
              'Review the plan again.', location);
          }
        }
        session = await provider.open();
        const reply = context
          ? await session.build({ reference, context, settings }, { timeoutMs: limits.buildMs })
          : await session.resolve({ reference, settings }, { timeoutMs: capability ? limits.pullMs : limits.resolveMs });
        const found = await engine.image(reply.id).catch((error) => {
          if (!(error instanceof RunError) || error.code !== 'IMAGE_NOT_LOCAL') throw error;
        });
        if (found?.id !== reply.id) {
          throw new RunError('IMAGE_UNVERIFIED', `The image source "${name}" named an image that the engine does not hold ` +
            'under that exact ID.', { plugin: name });
        }
        return { id: found.id, volumes: found.volumes };
      } catch (error) {
        if (!(error instanceof DiscoveryError) || !String(error.code).startsWith('PLUGIN_')) throw error;
        throw new RunError(String(error.code), error.message, { plugin: name });
      } finally {
        await session?.close();
        if (scratch) await rm(scratch, { recursive: true, force: true });
      }
    },
  };
}
