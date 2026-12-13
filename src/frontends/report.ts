import type { Source, Tool } from './contracts.ts';
import type { Data } from '../compose/yaml.ts';
interface Overlay { file: string | null; data: Data; frontend?: Source }
interface Report {
  version: 1; config: Data;
  source: { file: string | null; frontend: string | null; tool: (Tool & {version: string | null}) | null };
}
interface Selection {tree?: string; config?: string}
import { readOverlay } from '../plan/config.ts';
import { readTree } from '../tree.ts';
import { toolVersion } from './index.ts';

export const renderVersion = 1;

/**
 * `config render`: the configuration as the plain JSON that sbx checks and a grant approves. A YAML
 * or JSON overlay is printed as parsed. The schema is not applied here: `validate` does that.
 */
export async function renderReport({ tree = process.cwd(), config }: Selection = {}): Promise<Report> {
  const { root } = await readTree(tree);
  const { data, file, frontend }: Overlay = await readOverlay(root, config, { check: false });
  const tool = frontend ? { ...frontend.tool, version: await toolVersion(frontend.type, frontend.tool.path) } : null;
  return { version: renderVersion, source: { file, frontend: frontend?.type ?? null, tool }, config: data };
}
