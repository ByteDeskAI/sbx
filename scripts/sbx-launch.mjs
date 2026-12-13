#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { delimiter } from 'node:path';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSbx } from './ensure-sbx.mjs';

/**
 * @typedef {Object} LauncherExecutionResult
 * @property {number} exitCode
 * @property {NodeJS.Signals | null} signal
 */

/**
 * Ensure `sbx` is provisioned and execute it with forwarded CLI arguments.
 * @param {readonly string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<LauncherExecutionResult>}
 */
export async function launchSbx(argv, options = {}) {
  const baseEnv = options.env ?? process.env;
  const outcome = await ensureSbx({ env: baseEnv });
  if (!outcome.ok) {
    process.stderr.write(
      `[sbx] Automatic provisioning failed (${outcome.code}): ${outcome.message}\n`,
    );
    return { exitCode: 127, signal: null };
  }

  const childEnv = { ...baseEnv };
  if (!outcome.pathSurface.alreadyOnPath) {
    const existingPath = typeof childEnv.PATH === 'string' && childEnv.PATH.length > 0
      ? `${delimiter}${childEnv.PATH}`
      : '';
    childEnv.PATH = `${outcome.pathSurface.binDir}${existingPath}`;
  }

  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(outcome.binaryPath, [...argv], {
      stdio: 'inherit',
      env: childEnv,
    });

    /** @type {readonly NodeJS.Signals[]} */
    const forwardedSignals = ['SIGINT', 'SIGTERM'];
    /** @type {Array<[NodeJS.Signals, () => void]>} */
    const handlers = forwardedSignals.map((sig) => {
      const handler = () => {
        child.kill(sig);
      };
      process.on(sig, handler);
      return [sig, handler];
    });

    const cleanupListeners = () => {
      for (const [sig, handler] of handlers) {
        process.off(sig, handler);
      }
    };

    child.on('error', (error) => {
      cleanupListeners();
      rejectPromise(error);
    });

    child.on('exit', (code, signal) => {
      cleanupListeners();
      resolvePromise({ exitCode: code ?? 0, signal });
    });
  });
}

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const invokedDirectly = (() => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return realpathSync(resolve(entryArg)) === realpathSync(SCRIPT_PATH);
  } catch {
    return resolve(entryArg) === resolve(SCRIPT_PATH);
  }
})();

if (invokedDirectly) {
  const result = await launchSbx(process.argv.slice(2));
  if (result.signal) {
    process.kill(process.pid, result.signal);
  } else if (result.exitCode !== 0) {
    process.exitCode = result.exitCode;
  }
}
