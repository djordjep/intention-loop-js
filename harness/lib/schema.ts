// JSON Schema (draft 2020-12) validation for trace spans and review verdicts.
// Usage: node harness/lib/schema.ts --schema <schema.json> <file.jsonl|file.json>...
import Ajv2020Module from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonl } from './files.ts';

type ValidateFn = ((data: unknown) => boolean) & { errors?: Array<{ instancePath: string; message?: string }> | null };

// ajv ships CommonJS with an ESM-style `default`; unwrap for Node's native ESM loader.
const Ajv2020 = ((Ajv2020Module as unknown as { default?: unknown }).default ?? Ajv2020Module) as unknown as new (opts: object) => {
  compile(schema: object): ValidateFn;
};
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as unknown as (ajv: object) => void;

export const SCHEMA_DIR = join(import.meta.dirname, '..', 'schemas');
export const TRACE_SPAN_SCHEMA = join(SCHEMA_DIR, 'trace-span.schema.json');
export const REVIEW_VERDICT_SCHEMA = join(SCHEMA_DIR, 'review-verdict.schema.json');

const cache = new Map<string, ValidateFn>();

export function validator(schemaPath: string): (data: unknown) => string[] {
  let fn = cache.get(schemaPath);
  if (!fn) {
    const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
    addFormats(ajv);
    fn = ajv.compile(JSON.parse(readFileSync(schemaPath, 'utf8')));
    cache.set(schemaPath, fn);
  }
  const compiled = fn;
  return (data) => (compiled(data) ? [] : (compiled.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`));
}

export function validateJsonlFile(path: string, schemaPath = TRACE_SPAN_SCHEMA): { lines: number; errors: string[] } {
  const check = validator(schemaPath);
  const { lines, parseErrors } = readJsonl(path);
  const errors = parseErrors.map((e) => `line ${e.line}: ${e.message}`);
  lines.forEach((line, i) => { for (const e of check(line)) errors.push(`line ${i + 1}: ${e}`); });
  return { lines: lines.length + parseErrors.length, errors };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--schema');
  const schema = at >= 0 ? (args.splice(at, 2)[1] as string) : TRACE_SPAN_SCHEMA;
  let failed = 0;
  let total = 0;
  for (const file of args) {
    if (file.endsWith('.jsonl')) {
      const { lines, errors } = validateJsonlFile(file, schema);
      total += lines;
      if (errors.length) { failed++; console.log(`FAIL ${file}\n  ${errors.slice(0, 10).join('\n  ')}`); }
    } else {
      total += 1;
      const errors = validator(schema)(JSON.parse(readFileSync(file, 'utf8')));
      if (errors.length) { failed++; console.log(`FAIL ${file}\n  ${errors.join('\n  ')}`); }
    }
  }
  console.log(`${failed ? 'FAIL' : 'PASS'}: ${args.length} file(s), ${total} document(s) checked against ${schema}`);
  process.exit(failed || args.length === 0 ? 1 : 0);
}
