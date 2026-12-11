import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const DEFAULT_EXCLUDES = new Set(['node_modules', '.git', '.logs', '.data']);

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(path: string, globs: string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}

/** Repo-relative POSIX paths of every file under root, skipping generated/vendor dirs. */
export function walk(root: string, excludes: Iterable<string> = DEFAULT_EXCLUDES): string[] {
  const skip = new Set(excludes);
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) out.push(relative(root, full).split(sep).join('/'));
    }
  };
  if (existsSync(root)) visit(root);
  return out.sort();
}

export function glob(root: string, globs: string[], excludes?: Iterable<string>): string[] {
  return walk(root, excludes).filter((f) => matchesAny(f, globs));
}

export function readText(root: string, rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

export function isDir(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

export function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

export function readJsonl(path: string): { lines: unknown[]; parseErrors: Array<{ line: number; message: string }> } {
  const lines: unknown[] = [];
  const parseErrors: Array<{ line: number; message: string }> = [];
  if (!existsSync(path)) return { lines, parseErrors };
  readFileSync(path, 'utf8').split('\n').forEach((raw, i) => {
    if (!raw.trim()) return;
    try { lines.push(JSON.parse(raw)); } catch (err) { parseErrors.push({ line: i + 1, message: (err as Error).message }); }
  });
  return { lines, parseErrors };
}
