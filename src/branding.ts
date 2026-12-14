import { extname, join } from 'node:path';

export const commandName = 'sbx';
// The checkout and emitted package each pin their own adjacent launcher.
export const launcherPath = join(import.meta.dirname, '..', 'bin', commandName + extname(import.meta.filename));
