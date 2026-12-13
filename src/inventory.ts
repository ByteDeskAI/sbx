import type { Tree } from './tree.ts';
import type { Inventory } from './sources/index.ts';
interface Request { tree?: string | undefined; compose?: string | undefined }
type Report = Inventory & {version: 1; tree: Tree};
import { readSource } from './sources/index.ts';
import { readTree } from './tree.ts';

export const inventoryVersion = 1;

export async function readInventory({ tree = process.cwd(), compose }: Request = {}): Promise<Report> {
  const workspace = await readTree(tree);
  const inventory = await readSource(workspace.root, { kind: 'compose', path: compose });
  return { version: inventoryVersion, tree: workspace, ...inventory };
}
