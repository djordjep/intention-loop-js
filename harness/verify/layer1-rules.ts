// Pure zero-token Layer-1 rules. Each returns violations; the runner applies the baseline.
import { dirname, posix } from 'node:path';
import type { Boundary, PatternRule } from '../lib/config.ts';
import { lineOf, matchesAny } from '../lib/files.ts';

export interface Violation { rule: string; file: string; line: number; message: string }

const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|(?:^|[\s;(=])import\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|[\s;])import\s+['"]([^'"]+)['"]/gm;

export function importSpecifiers(source: string): Array<{ spec: string; index: number }> {
  const out: Array<{ spec: string; index: number }> = [];
  for (const m of source.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (spec) out.push({ spec, index: (m.index ?? 0) + Math.max(0, m[0].search(/import|export|require/)) });
  }
  return out;
}

export function checkBoundaries(file: string, source: string, boundaries: Boundary[]): Violation[] {
  const rules = boundaries.filter((b) => matchesAny(file, [b.from]));
  if (!rules.length) return [];
  const out: Violation[] = [];
  for (const { spec, index } of importSpecifiers(source)) {
    if (!spec.startsWith('.') && !spec.startsWith('/')) continue;
    const target = posix.normalize(posix.join(dirname(file).split('\\').join('/'), spec));
    for (const rule of rules) {
      if (matchesAny(target, rule.disallow) || rule.disallow.some((d) => matchesAny(`${target}/x`, [d]))) {
        out.push({ rule: 'import-boundary', file, line: lineOf(source, index), message: `${rule.from} must not import ${target} (${rule.reason})` });
      }
    }
  }
  return out;
}

export function checkPatterns(file: string, source: string, rules: PatternRule[]): Violation[] {
  const out: Violation[] = [];
  for (const rule of rules) {
    if (!matchesAny(file, rule.globs)) continue;
    const re = new RegExp(rule.pattern, (rule.flags ?? '').includes('g') ? rule.flags : `${rule.flags ?? ''}g`);
    for (const m of source.matchAll(re)) out.push({ rule: rule.id, file, line: lineOf(source, m.index ?? 0), message: rule.message });
  }
  return out;
}

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['private-key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g],
  ['openai-style-key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}/g],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['generic-credential-assignment', /\b(?:api[_-]?key|secret|access[_-]?token|auth[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*["'][A-Za-z0-9_\-/+=]{16,}["']/gi],
];

export function checkSecrets(file: string, source: string): Violation[] {
  const out: Violation[] = [];
  for (const [id, re] of SECRET_PATTERNS) {
    for (const m of source.matchAll(re)) {
      out.push({ rule: 'secret', file, line: lineOf(source, m.index ?? 0), message: `possible ${id}: ${m[0].slice(0, 6)}…` });
    }
  }
  return out;
}

/** Extracts CSS from .css files and from <style> blocks in .html files, preserving line numbers. */
export function cssOf(file: string, source: string): string {
  if (file.endsWith('.css')) return source;
  return source.replace(/<style[^>]*>([\s\S]*?)<\/style>|[^\n]/g, (all, css: string | undefined) => css ?? (all === '\n' ? '\n' : ' '));
}

export function checkCss(file: string, source: string): Violation[] {
  const css = cssOf(file, source).replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const out: Violation[] = [];
  css.split('\n').forEach((text, i) => {
    const line = i + 1;
    const isToken = /^\s*--[\w-]+\s*:/.test(text);
    if (!isToken && /:\s*[^;{}]*(?:#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\s*\()/.test(text)) {
      out.push({ rule: 'css-raw-color', file, line, message: 'raw color outside a :root design token; use var(--token)' });
    }
    if (/calc\(\s*100(?:vh|vw|dvh|svh|lvh|%)\s*[-+]\s*\d+(?:\.\d+)?px\s*\)/.test(text)) {
      out.push({ rule: 'css-magic-viewport-offset', file, line, message: 'magic pixel offset against the viewport; use grid rows / dvh layout instead' });
    }
    if (/\b100vh\b/.test(text)) {
      out.push({ rule: 'css-legacy-vh', file, line, message: '100vh breaks on mobile browser chrome; use dvh/svh' });
    }
    if (/(?:^|[\s;{])(?:(?:margin|padding|border)-(?:left|right|top|bottom)|left|right|top|bottom)\s*:|text-align\s*:\s*(?:left|right)\b/.test(text)) {
      out.push({ rule: 'css-physical-property', file, line, message: 'physical direction property; use logical properties (inline/block, inset-*)' });
    }
  });
  return out;
}

export function checkProvenance(file: string, source: string): Violation[] {
  return /^\s*\/\/\s*Intention:\s*\S+/m.test(source.split('\n').slice(0, 15).join('\n'))
    ? []
    : [{ rule: 'missing-provenance', file, line: 1, message: 'test/scenario suites need a Day-90 header: // Intention: intention/NNN-...#J1 | BDR-NNN' }];
}
