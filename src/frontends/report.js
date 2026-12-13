import { readOverlay } from '../plan/config.js';
import { readTree } from '../tree.ts';
import { toolVersion } from './index.js';

export const renderVersion = 1;

/**
 * `config render`: the configuration as the plain JSON that sbx checks and a grant approves. A YAML
 * or JSON overlay is printed as parsed. The schema is not applied here: `validate` does that.
 */
export async function renderReport({ tree = process.cwd(), config } = {}) {
  const { root } = await readTree(tree);
  const { data, file, frontend } = await readOverlay(root, config, { check: false });
  const tool = frontend ? { ...frontend.tool, version: await toolVersion(frontend.type, frontend.tool.path) } : null;
  return { version: renderVersion, source: { file, frontend: frontend?.type ?? null, tool }, config: data };
}
