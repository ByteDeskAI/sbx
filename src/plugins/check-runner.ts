import type { PluginProvider } from './provider.ts';

interface Response { readonly status: number; readonly body: string }
type Check = (response: Response) => Promise<string | undefined>;
import { DiscoveryError } from '../errors.ts';

export const runnerLimits = Object.freeze({ bodyBytes: 256 * 1024 });
export const runnerFailure = 'CHECK_RUNNER';

/**
 * The check port, filled by an installed check plug-in. The core makes the request and keeps the
 * timeout, the identity checks and the status comparison. The plug-in is handed the status and the
 * body, and nothing else: no header, no URL, no environment. Its answer becomes pass, or fail with a
 * code. A plug-in that fails in any way fails the check with CHECK_RUNNER.
 */
export function checkRunner(provider: PluginProvider<'check'>, id: string, signal?: AbortSignal): Check {
  return async ({ status, body }) => {
    let session;
    try {
      session = await provider.open();
      const cut = Buffer.from(body).subarray(0, runnerLimits.bodyBytes).toString('utf8');
      const stopped = Promise.withResolvers<never>();
      const stop = () => stopped.reject(signal?.reason);
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      try {
        const { passed, code } = await Promise.race([session.check({ id, status, body: cut }), stopped.promise]);
        return passed ? undefined : code ?? runnerFailure;
      } finally {
        signal?.removeEventListener('abort', stop);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!(error instanceof DiscoveryError)) throw error;
      return runnerFailure;
    } finally {
      await session?.close();
    }
  };
}
