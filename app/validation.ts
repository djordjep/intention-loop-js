// Intention: intention/001-retry-board.html#constraints | BDR-004 | BDR-005
export type FieldError = { field: string; code: string };
export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: FieldError[] };

export interface CreatePaymentInput { customer: string; amount_cents: number; currency: 'EUR' | 'USD' }
export interface LoginInput { email: string; password: string }
export interface RetryInput { note: string | null }

const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u;
const CONFUSABLE_SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function unknownKeys(body: Record<string, unknown>, allowed: string[]): FieldError[] {
  return Object.keys(body).filter((k) => !allowed.includes(k)).map((k) => ({ field: k, code: 'unknown_field' }));
}

/** A single word mixing Latin/Cyrillic/Greek letters is a homoglyph spoof (BDR-004). */
export function hasMixedScriptWord(text: string): boolean {
  return text.split(/[\s\-'’.,&]+/u).some((word) => {
    let scripts = 0;
    for (const re of CONFUSABLE_SCRIPTS) if (re.test(word)) scripts++;
    return scripts > 1;
  });
}

export function parseCustomer(raw: unknown): { value?: string; error?: string } {
  if (typeof raw !== 'string') return { error: 'required' };
  const value = raw.normalize('NFC').trim();
  if (value.length < 1 || [...value].length > 80) return { error: 'length' };
  if (INVISIBLE.test(value)) return { error: 'invisible_character' };
  if (hasMixedScriptWord(value)) return { error: 'mixed_script' };
  return { value };
}

export function parseCreatePayment(body: unknown): Parsed<CreatePaymentInput> {
  if (!isRecord(body)) return { ok: false, errors: [{ field: '$', code: 'object_required' }] };
  const errors = unknownKeys(body, ['customer', 'amount_cents', 'currency']);
  const customer = parseCustomer(body.customer);
  if (customer.error) errors.push({ field: 'customer', code: customer.error });
  const amount = body.amount_cents;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > 1_000_000) {
    errors.push({ field: 'amount_cents', code: 'range' });
  }
  const currency = body.currency;
  if (currency !== 'EUR' && currency !== 'USD') errors.push({ field: 'currency', code: 'unsupported' });
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { customer: customer.value as string, amount_cents: amount as number, currency: currency as 'EUR' | 'USD' } };
}

export function parseLogin(body: unknown): Parsed<LoginInput> {
  if (!isRecord(body)) return { ok: false, errors: [{ field: '$', code: 'object_required' }] };
  const errors = unknownKeys(body, ['email', 'password']);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!email || email.length > 200) errors.push({ field: 'email', code: 'required' });
  if (typeof body.password !== 'string' || !body.password || body.password.length > 200) errors.push({ field: 'password', code: 'required' });
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { email, password: body.password as string } };
}

export function parseRetry(body: unknown): Parsed<RetryInput> {
  if (!isRecord(body)) return { ok: false, errors: [{ field: '$', code: 'object_required' }] };
  const errors = unknownKeys(body, ['note']);
  const note = body.note ?? null;
  if (note !== null && (typeof note !== 'string' || note.length > 200 || INVISIBLE.test(note))) {
    errors.push({ field: 'note', code: 'invalid' });
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { note: note as string | null } };
}
