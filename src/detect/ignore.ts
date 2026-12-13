export interface Rule { base: string; negated: boolean; directory: boolean; regex: RegExp }
type Match = (path: string) => boolean;

// A subset of gitignore matching. It covers `.gitignore` files at the root and in folders, blank
// lines and `#` comments, `!` negation, a trailing `/` for folders only, a leading or inner `/` that
// anchors a pattern to its own folder, `*`, `?`, `[...]` classes, `**` and backslash escapes.
// It does not read `.git/info/exclude`, a global excludes file or the index, so a tracked file that
// matches a pattern still counts as ignored.

const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

function translate(pattern: string) {
  let source = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern.charAt(i);
    if (char === '\\' && i + 1 < pattern.length) {
      source += literal(pattern.charAt(i += 1));
    } else if (char === '*' && pattern[i + 1] === '*') {
      const end = i + 2;
      const whole = (i === 0 || pattern[i - 1] === '/') && (end === pattern.length || pattern[end] === '/');
      // `**/` spans zero or more folders and a trailing `/**` spans everything inside. Anywhere else
      // two stars act as one.
      source += !whole ? '[^/]*' : end === pattern.length ? '.*' : '(?:.*/)?';
      i = whole ? end : end - 1;
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else if (char === '[' && pattern.indexOf(']', i + 2) !== -1) {
      const close = pattern.indexOf(']', i + 2);
      const body = pattern.slice(i + 1, close);
      const negated = body[0] === '!' || body[0] === '^';
      source += `[${negated ? '^' : ''}${(negated ? body.slice(1) : body).replace(/[\\\]^]/g, '\\$&')}]`;
      i = close;
    } else {
      source += literal(char);
    }
  }
  return source;
}

/** Compiles one pattern line. Returns null for a blank line or a comment. */
export function compilePattern(line: string, base = ''): Rule | null {
  let pattern = line.replace(/\r$/, '').replace(/(?<!\\) +$/, '');
  if (!pattern || pattern.startsWith('#')) return null;
  const negated = pattern.startsWith('!');
  if (negated) pattern = pattern.slice(1);
  const directory = pattern.endsWith('/');
  if (directory) pattern = pattern.slice(0, -1);
  const anchored = pattern.includes('/');
  if (pattern.startsWith('/')) pattern = pattern.slice(1);
  if (!pattern) return null;
  try {
    return { base, negated, directory, regex: new RegExp(`^${anchored ? '' : '(?:.*/)?'}${translate(pattern)}$`, 's') };
  } catch {
    return null; // A class such as [z-a] matches nothing in Git either.
  }
}

export const parseIgnore = (text: string, base = ''): Rule[] => text.split('\n').map((line) => compilePattern(line, base)).filter(rule => rule !== null);

/** The last matching rule decides, as in Git. A file inside an ignored folder is never asked about. */
export function isIgnored(rules: readonly Rule[], path: string, directory: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directory && !directory) continue;
    if (rule.base && !path.startsWith(rule.base + '/')) continue;
    if (rule.regex.test(rule.base ? path.slice(rule.base.length + 1) : path)) ignored = !rule.negated;
  }
  return ignored;
}

/** Matches detector file patterns, which use the same syntax without negation. */
export function matcher(patterns: readonly string[]): Match {
  const rules = patterns.map((pattern) => compilePattern(pattern)).filter(rule => rule !== null);
  return (path) => rules.some(({ regex }) => regex.test(path));
}
