import { DiscoveryError, type SourceLocation } from '../errors.ts';
import { createRegistry } from '../providers/registry.ts';

/**
 * The image port. An image source turns the reference a plan names into the exact image ID on the
 * run's engine. The launcher starts a workload from that ID and never from a name.
 *
 * Rules every source keeps:
 * - Images are local only. A source without `pull` never contacts a registry. It asks the engine it
 *   is given for the reference and reads nothing else.
 * - Return the engine's exact ID. Fail with a coded error when the reference is absent, such as
 *   `IMAGE_NOT_LOCAL`. Never fall back to another reference or tag.
 * - Create, start and remove nothing on the engine. `resolve` only looks up, unless the source
 *   lists a capability below and the grant approved that work.
 * - Pulling and building are approved capabilities. A source lists `pull` or `build` only when it
 *   can do that work, and the plan shows the need as a row in `trust review` before any run. A
 *   build shows as a `build` row with its context and Dockerfile.
 *
 */
export interface ResolvedImage { id: string; volumes: readonly string[] }
export interface ImageEngine { image(reference: string): Promise<ResolvedImage> }
export type Capability = 'pull' | 'build';
export interface ImageSource {
  type: string;
  capabilities: readonly Capability[];
  resolve(reference: string, engine: ImageEngine): Promise<ResolvedImage>;
}
interface ImagePlan {
  capabilities?: { containers?: readonly { id: string; build?: unknown }[] };
  workloads?: readonly { id: string; location?: SourceLocation }[];
}
interface Need { capability: Capability; workload: string }

/** What a source may do beyond a lookup. Each one needs an approved row in the grant. */
export const imageCapabilities = Object.freeze(['pull', 'build']);

export const imageSources = createRegistry<ImageSource>('image source', ['resolve']);

// Today's behavior: the image must already be on the accepted local engine.
imageSources.register({ type: 'preloaded', capabilities: [], resolve: (reference, engine) => engine.image(reference) });

/** The source every run uses. Settings cannot bind this port yet. */
export const imageSource = (): Readonly<ImageSource> => imageSources.get('preloaded');

/** What a compiled plan asks of its image source, with the workload that needs each item. */
export function imageNeeds(plan: ImagePlan): Need[] {
  return (plan.capabilities?.containers ?? []).filter(({ build }) => build)
    .map(({ id }) => ({ capability: 'build', workload: id }));
}

/** Fails with `PROVIDER_CAPABILITY` when the source does not list the capability. */
export function requireImageCapability(source: Pick<ImageSource, 'type' | 'capabilities'>, capability: Capability,
  workload?: string, location?: SourceLocation): void {
  if (source.capabilities?.includes(capability)) return;
  throw new DiscoveryError('PROVIDER_CAPABILITY', `The ${source.type} image source cannot provide "${capability}"` +
    `${workload === undefined ? '' : `, which "${workload}" needs`}.`, location);
}

/** Fails with `PROVIDER_CAPABILITY` when the plan needs a pull or a build that the source cannot do. */
export function checkImageCapabilities(plan: ImagePlan, source = imageSource()): void {
  for (const { capability, workload } of imageNeeds(plan)) {
    requireImageCapability(source, capability, workload, plan.workloads?.find(({ id }) => id === workload)?.location);
  }
}
