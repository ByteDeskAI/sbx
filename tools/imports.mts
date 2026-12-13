import { readFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import ts from 'typescript';

type DependencyMap = ReadonlyMap<string, ReadonlySet<string>>;

function imports(path: string, text: string): ReadonlySet<string> {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const edges = new Set<string>();
  function visit(node: ts.Node): void {
    const specifier = ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly ? node.moduleSpecifier
      : ts.isExportDeclaration(node) && !node.isTypeOnly ? node.moduleSpecifier
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0]
      : undefined;
    if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith('.')) {
      edges.add(normalize(join(dirname(path), specifier.text)));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return edges;
}

function reachable(graph: DependencyMap, root: string): ReadonlySet<string> {
  const found = new Set<string>();
  function follow(name: string): void {
    for (const edge of graph.get(name) ?? []) {
      if (found.has(edge)) continue;
      found.add(edge);
      follow(edge);
    }
  }
  follow(root);
  return found;
}

// During migration every newly typed module must be outside all runtime cycles.
export async function checkImports(paths: readonly string[]): Promise<void> {
  const graph = new Map<string, ReadonlySet<string>>();
  for (const path of paths.filter((file) => /^(?:bin|src)\/.*\.[cm]?[jt]s$/.test(file))) {
    graph.set(path, imports(path, await readFile(path, 'utf8')));
  }
  for (const path of graph.keys()) {
    if (!path.endsWith('.ts')) continue;
    const dependencies = reachable(graph, path);
    if (dependencies.has(path)) throw new Error('Runtime dependency cycle involving ' + path);
    if (path.startsWith('src/domain/')) {
      for (const edge of dependencies) {
        if (!edge.startsWith('src/domain/')) throw new Error('Domain depends on ' + edge);
      }
    }
  }
}
