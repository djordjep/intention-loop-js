// Reads PR-frozen intention pages in either supported format (BDR-010 of the spec):
// HTML hooks (#goals, #non-goals, #constraints, #journeys, data-journey) or
// Markdown headings (## Goals, ## Non-Goals, ## Constraints, ## Journeys, ### J1: ...).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Journey { id: string; title: string; text: string; ref: string }
export interface Intention {
  file: string;
  number: string;
  format: 'html' | 'md';
  title: string;
  status: string;
  goals: string;
  nonGoals: string;
  constraints: string;
  journeys: Journey[];
  bdr: string[];
  adr: string[];
  missingHooks: string[];
}

const strip = (html: string): string =>
  html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();

function htmlSection(html: string, id: string): string | null {
  const m = new RegExp(`<section[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</section>`, 'i').exec(html);
  return m ? (m[1] as string) : null;
}

function mdSection(md: string, heading: RegExp): string | null {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => heading.test(l));
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim();
}

const unique = (xs: string[]): string[] => [...new Set(xs)].sort();

export function parseIntention(file: string, text: string): Intention {
  const number = /(\d{3})-/.exec(file)?.[1] ?? '000';
  if (file.endsWith('.md')) {
    const goals = mdSection(text, /^##\s+Goals\b/i);
    const nonGoals = mdSection(text, /^##\s+Non-Goals\b/i);
    const constraints = mdSection(text, /^##\s+Constraints\b/i);
    const journeysText = mdSection(text, /^##\s+Journeys\b/i);
    const journeys: Journey[] = [];
    const re = /^###\s+(J\d+):\s*(.+)$/gm;
    let m: RegExpExecArray | null;
    const body = journeysText ?? '';
    const heads: Array<{ id: string; title: string; at: number; end: number }> = [];
    while ((m = re.exec(body))) heads.push({ id: m[1] as string, title: (m[2] as string).trim(), at: m.index, end: re.lastIndex });
    heads.forEach((h, i) => journeys.push({
      id: h.id, title: h.title, text: body.slice(h.end, heads[i + 1]?.at ?? body.length).trim(), ref: `${file}#${h.id.toLowerCase()}`,
    }));
    const status = /\*\*Status:\*\*\s*([^\n(]+)/.exec(text)?.[1]?.trim() ?? 'unknown';
    return {
      file, number, format: 'md', status,
      title: /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? file,
      goals: goals ?? '', nonGoals: nonGoals ?? '', constraints: constraints ?? '', journeys,
      bdr: unique(text.match(/BDR-\d{3}/g) ?? []), adr: unique(text.match(/ADR-\d{3}/g) ?? []),
      missingHooks: [['## Goals', goals], ['## Non-Goals', nonGoals], ['## Constraints', constraints], ['## Journeys', journeysText]]
        .filter(([, v]) => v === null).map(([k]) => k as string).concat(journeysText !== null && !journeys.length ? ['### J1: ...'] : []),
    };
  }
  const goals = htmlSection(text, 'goals');
  const nonGoals = htmlSection(text, 'non-goals');
  const constraints = htmlSection(text, 'constraints');
  const journeysHtml = htmlSection(text, 'journeys');
  const journeys: Journey[] = [];
  const re = /<article[^>]*\bdata-journey="(J\d+)"[^>]*>([\s\S]*?)<\/article>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(journeysHtml ?? ''))) {
    const inner = m[2] as string;
    const title = strip(/<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(inner)?.[1] ?? m[1] as string).replace(/^J\d+\s*·\s*/, '');
    journeys.push({ id: m[1] as string, title, text: strip(inner), ref: `${file}#${m[1]}` });
  }
  return {
    file, number, format: 'html',
    status: /data-status="([^"]+)"/.exec(text)?.[1] ?? 'unknown',
    title: strip(/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(text)?.[1] ?? file),
    goals: strip(goals ?? ''), nonGoals: strip(nonGoals ?? ''), constraints: strip(constraints ?? ''), journeys,
    bdr: unique([...text.matchAll(/data-bdr="(BDR-\d{3})"/g)].map((x) => x[1] as string)),
    adr: unique([...text.matchAll(/data-adr="(ADR-\d{3})"/g)].map((x) => x[1] as string)),
    missingHooks: [['#goals', goals], ['#non-goals', nonGoals], ['#constraints', constraints], ['#journeys', journeysHtml]]
      .filter(([, v]) => v === null).map(([k]) => k as string).concat(journeysHtml !== null && !journeys.length ? ['data-journey'] : []),
  };
}

export function loadIntentions(root: string, dir: string): Intention[] {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((f) => /^\d{3}-[\w-]+\.(html|md)$/.test(f))
    .sort()
    .map((f) => parseIntention(`${dir}/${f}`, readFileSync(join(abs, f), 'utf8')));
}

/** Statuses recorded in intention/index.{html,md}: data-intention-id="001" data-status="merged". */
export function indexStatuses(root: string, dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of ['index.html', 'index.md']) {
    const path = join(root, dir, name);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    for (const m of text.matchAll(/data-intention-id="(\d{3})"[^>]*data-status="([\w-]+)"/g)) out.set(m[1] as string, m[2] as string);
    for (const m of text.matchAll(/^\|\s*(\d{3})\s*\|.*\|\s*(merged|draft|superseded)\s*\|/gim)) out.set(m[1] as string, (m[2] as string).toLowerCase());
  }
  return out;
}

export function bdrSections(root: string, file: string): { current: string; open: string; superseded: string } | null {
  const path = join(root, file);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, 'utf8');
  const section = (name: string): string => mdSection(text, new RegExp(`^##\\s+${name}\\b`, 'i')) ?? '';
  return { current: section('Current'), open: section('Open'), superseded: section('Superseded') };
}
