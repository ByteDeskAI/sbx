import type { Endpoint } from './contracts.ts';
interface Target extends Endpoint { current(): boolean; failure(): string | undefined }
import type { Context } from './contracts.ts';
import { compiled } from '../probes.ts';
import { RunError } from '../errors.ts';
import { listenerTLS, privateOutput } from '../exports.ts';
import { startGateway } from '../gateway.ts';
import { startProcess, waitCommand } from './commands.ts';
import { inspectPublication, nativeOwnershipFailure } from './readiness.ts';

const forwardAge = 2_000;

export async function endpointFor(ctx: Context, id: string, maxAge = forwardAge): Promise<Target | undefined> {
  const { live, endpoints, signal } = ctx;
  const current = live.get(id);
  const endpoint = endpoints.get(id)?.find(({ protocol }) => protocol === 'tcp');
  if (!current || !endpoint || current.readyAt === undefined || current.child?.result) return undefined;
  const stillCurrent = () => !signal.aborted && live.get(id) === current && !current.child?.result &&
    !current.ownershipFailure;
  const ownership = await nativeOwnershipFailure(ctx, id, current, maxAge);
  if (ownership) throw ownership;
  if (!stillCurrent()) return undefined;
  if (current.id) {
    // Concurrent requests can share an in-flight Docker identity inspection.
    current.publicationCheck ??= inspectPublication(ctx, id, current, false).finally(() => {
      current.publicationCheck = undefined;
    });
    const visible = await current.publicationCheck;
    if (!visible?.running || !stillCurrent()) return undefined;
  }
  return { ...endpoint, current: stillCurrent, failure: () => current.ownershipFailure?.code };
}

export async function launchListeners(ctx: Context): Promise<void> {
  const { plan, signal, tmp, values, root, listeners, run, routeTargets } = ctx;
  for (const listener of plan.instance.listeners) {
    signal.throwIfAborted();
    const { id, tls, location } = listener;
    let output;
    if (tls !== 'off' && tls.provider) {
      if (!compiled(tls.provider.argv)) throw new RunError('TLS_PROVIDER', 'Missing compiled certificate provider.');
      output = await privateOutput(tmp, 'tls');
      const provider = { id, location, cwd: '.', environment: [] };
      const handle = await startProcess(ctx, provider, 'certificateProvider', values.argv(tls.provider.argv, provider),
        { SBX_TLS_DIR: output.directory, SBX_TLS_OUTPUT: output.file }, signal);
      const result = await waitCommand(ctx, handle, 15_000, signal);
      if (result?.code !== 0) throw new RunError('TLS_PROVIDER', 'The certificate provider did not complete successfully.',
        { step: id, location, exitCode: result?.code });
    }
    const material = await listenerTLS(listener, root, output);
    listeners.set(id, await startGateway(listener, plan.routes, run, material,
      (target) => endpointFor(ctx, routeTargets.get(target) ?? target), signal));
  }
}
