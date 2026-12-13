import type { Detector, Contribution } from '../port.ts';
import { fact } from '../facts.ts';
import { dirname, eachFile, workloadId } from '../text.ts';

// An env template lists the keys an app reads. The core hands this detector key names only: each
// line arrives as `KEY=`, empty, or `?` for a line that is neither a key nor a comment. The values
// never leave the core, so they can't reach a fact, a quote or a warning.
export const envTemplatesDetector: Detector = {
  type: 'env-templates',
  tiers: ['inferred'],
  scope: 'app',
  templates: true,
  files: ['.env.example', '.env.sample', '.env.template', '.env.dist'],
  detect: ({ files, app, warn }) => eachFile(files, warn, (file) => {
    const workload = workloadId(dirname(file.path), app);
    const seen = new Set();
    const facts: Contribution[] = [];
    for (const [index, text] of file.text.split('\n').entries()) {
      const key = text.endsWith('=') ? text.slice(0, -1) : undefined;
      if (text === '?') warn({ code: 'DETECT_INVALID_FILE', message: 'Expected a KEY=value line.', file: file.path, line: index + 1 });
      if (!key || seen.has(key)) continue;
      seen.add(key);
      facts.push(fact('environment-key', { key, workload }, file, index + 1, key));
    }
    return facts;
  }),
};
