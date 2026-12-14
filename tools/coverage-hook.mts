// Instrument Node processes that inherit the test environment. NODE_V8_COVERAGE would
// also be injected into children explicitly launched with a private environment.
import { Session } from 'node:inspector';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const directory = new URL(import.meta.url).searchParams.get('output');
if (!directory) throw new Error('Expected a private coverage directory');
const root = new URL('../', import.meta.url).href;
const session = new Session();
session.connect();
session.post('Profiler.enable');
session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
process.once('exit', () => {
  session.post('Profiler.takePreciseCoverage', (error, { result }) => {
    if (error) throw error;
    const scripts = result.filter(({ url }) => url.startsWith(root) && !url.includes('/node_modules/'));
    if (scripts.length) writeFileSync(join(fileURLToPath(directory), randomUUID() + '.json'), JSON.stringify(scripts),
      { flag: 'wx', mode: 0o600 });
  });
  session.disconnect();
});
