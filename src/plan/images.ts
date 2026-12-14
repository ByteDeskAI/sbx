import type { Options } from '../plugins/provider.ts';
import type { Pin } from '../plugins/store.ts';
import type { Work } from './contracts.ts';
import type { Overlay } from './config.ts';
import { imageCapabilities } from '../images/index.ts';
import { snapshotContext } from '../images/context.ts';
import { readManifest } from '../plugins/manifest.ts';
import { selectPlugin } from '../plugins/provider.ts';

/**
 * Looks up the image plug-in each workload names. Only the machine installs one, and only a tested
 * one is used. The plan keeps its version and hash, what it does beyond a lookup, and for a build
 * the digest of the context, so that `trust review` shows all of it before any run.
 */
export async function compileImageSources(plans: readonly Work[], config: Overlay, root: string,
  plugins: Options, use: (pin: Pin) => void): Promise<void> {
  let context: Awaited<ReturnType<typeof snapshotContext>> | undefined;
  for (const plan of plans) {
    if (!plan.imageSource) continue;
    const location = config.at('services', plan.id, 'imageSource');
    const provider = await selectPlugin('image', plan.imageSource.source, { ...plugins, location });
    const { capabilities = [] } = await readManifest(provider.installed.directory);
    // A source that can do both is asked to build.
    const capability = imageCapabilities.toReversed().find((name) => capabilities.includes(name));
    const { name, version, sha256 } = provider.plugin;
    use(provider.plugin);
    plan.imageSource = {
      source: name, version, sha256, ...(capability && { capability }),
      ...(capability === 'build' && { context: context ??= await snapshotContext(root, undefined) }),
    };
  }
}
