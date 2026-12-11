import { spawn, spawnSync } from 'node:child_process';

export interface RunResult { code: number; stdout: string; stderr: string; ms: number }

export function run(cmd: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<RunResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cmd[0] as string, cmd.slice(1), { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d; });
    child.stderr.on('data', (d: Buffer) => { stderr += d; });
    const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs) : undefined;
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, ms: Date.now() - started });
    });
    child.on('error', (err) => resolve({ code: 127, stdout, stderr: String(err), ms: Date.now() - started }));
  });
}

export function git(root: string, args: string[]): string | null {
  const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return res.status === 0 ? res.stdout : null;
}

/**
 * The subset of `files` git would ignore. Tracked files are never reported (git applies ignore
 * rules only to untracked paths), so a force-added secret stays visible. Empty outside a repo.
 */
export function gitIgnored(root: string, files: string[]): Set<string> {
  if (!files.length) return new Set();
  const res = spawnSync('git', ['check-ignore', '--stdin'], { cwd: root, encoding: 'utf8', input: files.join('\n') });
  // Exit 1 = nothing ignored; 128 = not a git repo.
  return new Set(res.status === 0 ? res.stdout.split('\n').filter(Boolean) : []);
}

/** Integration branches a feature branch is measured against, in preference order. */
export const MAIN_BRANCHES = ['origin/main', 'main', 'origin/master', 'master'];

export function mergeBases(root: string, refs = MAIN_BRANCHES): Array<{ ref: string; sha: string }> {
  return refs.flatMap((ref) => {
    const sha = git(root, ['merge-base', 'HEAD', ref])?.trim();
    return sha ? [{ ref, sha }] : [];
  });
}
