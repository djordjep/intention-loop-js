// Content-addressed cell checkpoints so a partial review resumes without rebilling finished cells.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CellAnswer, Usage } from './llm.ts';

export interface Checkpoint { answer: CellAnswer; usage: Usage; model: string }

export function sliceHash(model: string, system: string, slice: string): string {
  return createHash('sha256').update(JSON.stringify({ model, system, slice })).digest('hex');
}

export function checkpointFile(dir: string, fingerprint: string, hash: string): string {
  return join(dir, fingerprint, `${hash}.json`);
}

export function readCheckpoint(dir: string, fingerprint: string, hash: string): Checkpoint | null {
  const file = checkpointFile(dir, fingerprint, hash);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Checkpoint;
    if (!parsed?.answer || !parsed.usage) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeCheckpoint(dir: string, fingerprint: string, hash: string, saved: Checkpoint): void {
  const file = checkpointFile(dir, fingerprint, hash);
  mkdirSync(join(dir, fingerprint), { recursive: true });
  writeFileSync(file, `${JSON.stringify(saved)}\n`);
}

/** This invocation billed nothing; the original call's usage stays on the checkpoint. */
export function resumedUsage(): Usage {
  return { prompt_tokens: 0, completion_tokens: 0, cost_usd: 0, latency_ms: 0, resumed: true };
}
