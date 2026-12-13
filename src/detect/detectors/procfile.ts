import type { Detector, Contribution } from '../port.ts';
import { fact } from '../facts.ts';
import { dirname, eachFile, lines, workloadId } from '../text.ts';

// A Procfile names process types and the command that starts each one. By convention the `web`
// process listens on the port given in PORT.
export const procfileDetector: Detector = {
  type: 'procfile',
  tiers: ['declared'],
  scope: 'app',
  files: ['Procfile', 'Procfile.dev'],
  detect: ({ files, app, warn }) => eachFile(files, warn, (file) => {
    const folder = dirname(file.path);
    const prefix = workloadId(folder, app);
    if (!prefix) return [];
    const facts: Contribution[] = [];
    for (const { text, line } of lines(file.text).filter((entry) => !entry.text.startsWith('#'))) {
      const [, name, command] = /^([A-Za-z0-9_-]+):\s*(\S.*)$/.exec(text) ?? [];
      if (!name) {
        warn({ code: 'DETECT_INVALID_FILE', message: 'Expected a "name: command" line.', file: file.path, line });
        continue;
      }
      const workload = prefix === 'web' ? name : `${prefix}-${name}`;
      facts.push(fact('workload', { workload, path: folder }, file, line),
        fact('start-command', { workload, command }, file, line, text));
      if (name === 'web') facts.push(fact('port', { workload, env: 'PORT' }, file, line));
    }
    return facts;
  }),
};
