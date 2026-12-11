// @ts-check
// Intention: intention/001-retry-board.html#journeys | BDR-001 | BDR-004 | BDR-008
const SESSION_KEY = 'il.session';
const POLL_MS = 600;

/** @param {string} sel */
const $ = (sel) => /** @type {HTMLElement} */ (document.querySelector(sel));
const toast = /** @type {HTMLOutputElement} */ ($('[data-testid="toast"]'));
const views = { login: $('[data-view="login"]'), board: $('[data-view="board"]') };
const inflightRetries = new Set();
/** @type {ReturnType<typeof setTimeout> | undefined} */
let pollTimer;
let recordKey = crypto.randomUUID();

/** Never trust the stored shape: anything malformed means "signed out". */
function readSession() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null');
    return parsed && typeof parsed.token === 'string' && /^[\w-]{16,128}$/.test(parsed.token) ? { token: parsed.token } : null;
  } catch {
    return null;
  }
}

/** @param {string} message */
function say(message) {
  toast.textContent = message;
}

/**
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 * @param {Record<string, string>} [headers]
 */
async function api(method, path, body, headers = {}) {
  const session = readSession();
  const res = await fetch(path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(session ? { authorization: `Bearer ${session.token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && path !== '/api/login') {
    localStorage.removeItem(SESSION_KEY);
    show('login');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, data };
}

/** @param {'login' | 'board'} name */
function show(name) {
  views.login.hidden = name !== 'login';
  views.board.hidden = name !== 'board';
  $('[data-action="logout"]').hidden = name !== 'board';
  $('[data-testid="who"]').hidden = name !== 'board';
  if (name === 'login') clearTimeout(pollTimer);
}

/** @param {number} cents @param {string} currency */
function money(cents, currency) {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);
}

const COLUMN = /** @type {Record<string, string>} */ ({ failed: 'failed', queued: 'active', retrying: 'active', succeeded: 'succeeded', abandoned: 'abandoned' });
const LABEL = /** @type {Record<string, string>} */ ({ failed: 'Failed', queued: 'Queued', retrying: 'Retrying', succeeded: 'Recovered', abandoned: 'Abandoned' });

/** @param {any} p */
function renderCard(p) {
  const tpl = /** @type {HTMLTemplateElement} */ (document.getElementById('card-template'));
  const li = /** @type {HTMLLIElement} */ (/** @type {DocumentFragment} */ (tpl.content.cloneNode(true)).firstElementChild);
  li.dataset.paymentId = String(p.id);
  li.dataset.status = p.status;
  /** @type {HTMLElement} */ (li.querySelector('.customer')).textContent = p.customer;
  /** @type {HTMLElement} */ (li.querySelector('.amount')).textContent = money(p.amount_cents, p.currency);
  /** @type {HTMLElement} */ (li.querySelector('.status')).textContent = LABEL[p.status] ?? p.status;
  /** @type {HTMLElement} */ (li.querySelector('.attempts')).textContent = `${p.attempt_count} attempt${p.attempt_count === 1 ? '' : 's'}`;
  /** @type {HTMLElement} */ (li.querySelector('.error')).textContent = p.last_error ?? '';
  const retry = /** @type {HTMLButtonElement} */ (li.querySelector('[data-action="retry"]'));
  if (p.status === 'failed' || p.status === 'abandoned') {
    retry.disabled = inflightRetries.has(p.id);
    retry.addEventListener('click', () => onRetry(p, retry));
  } else {
    retry.remove();
  }
  /** @type {HTMLButtonElement} */ (li.querySelector('[data-action="details"]')).addEventListener('click', () => openDetails(p.id));
  return li;
}

async function refresh() {
  clearTimeout(pollTimer);
  const { status, data } = await api('GET', '/api/payments');
  if (status !== 200 || !data) return;
  for (const list of document.querySelectorAll('[data-list]')) {
    if (list.closest('.columns')) list.replaceChildren();
  }
  for (const p of data.payments) {
    $(`[data-list="${COLUMN[p.status] ?? 'failed'}"]`).append(renderCard(p));
  }
  if (data.payments.some((/** @type {any} */ p) => p.status === 'queued' || p.status === 'retrying')) {
    pollTimer = setTimeout(() => void refresh().catch(() => undefined), POLL_MS);
  }
}

/** @param {any} p @param {HTMLButtonElement} button */
async function onRetry(p, button) {
  if (inflightRetries.has(p.id)) return;
  inflightRetries.add(p.id);
  button.disabled = true;
  try {
    const { status } = await api('POST', `/api/payments/${p.id}/retry`, {});
    if (status === 202) say(`Retry queued for ${p.customer}`);
    else if (status === 409) say(`${p.customer} is already being retried`);
    else if (status === 404) say('That payment no longer exists in this workspace');
    else say(`Retry failed (${status})`);
  } catch {
    say('Network interrupted — retry not confirmed, refreshing the board');
  } finally {
    inflightRetries.delete(p.id);
    await refresh().catch(() => undefined);
  }
}

/** @param {number} id */
async function openDetails(id) {
  const { status, data } = await api('GET', `/api/payments/${id}`);
  if (status !== 200 || !data) return say('Could not load attempts');
  const list = $('[data-list="attempts"]');
  list.replaceChildren(...data.payment.attempts.map((/** @type {any} */ a) => {
    const li = document.createElement('li');
    li.textContent = `#${a.attempt} · ${a.outcome}${a.http_status ? ` (${a.http_status})` : ''} · ${a.duration_ms} ms`;
    return li;
  }));
  if (!data.payment.attempts.length) list.textContent = 'No attempts yet.';
  /** @type {HTMLDialogElement} */ ($('[data-dialog="details"]')).showModal();
}

/** @param {SubmitEvent} event */
async function onRecord(event) {
  event.preventDefault();
  const form = /** @type {HTMLFormElement} */ (event.currentTarget);
  const fieldset = /** @type {HTMLFieldSetElement} */ (form.querySelector('fieldset'));
  if (fieldset.disabled) return;
  const fields = new FormData(form);
  fieldset.disabled = true;
  try {
    const { status, data } = await api('POST', '/api/payments', {
      customer: String(fields.get('customer') ?? ''),
      amount_cents: Number(fields.get('amount_cents')),
      currency: String(fields.get('currency') ?? 'EUR'),
    }, { 'idempotency-key': recordKey });
    if (status === 201 || status === 200) {
      say(`Recorded failed charge for ${data.payment.customer}`);
      form.reset();
      recordKey = crypto.randomUUID();
    } else if (status === 422) {
      const codes = (data?.details ?? []).map((/** @type {any} */ d) => d.code);
      say(codes.includes('mixed_script') ? 'Customer name mixes alphabets (e.g. Latin and Cyrillic) — please retype it'
        : codes.includes('invisible_character') ? 'Customer name contains invisible characters'
        : 'Please check the highlighted fields');
    } else {
      say(`Could not record (${status})`);
    }
  } catch {
    say('Network interrupted — nothing recorded yet, please resubmit');
  } finally {
    fieldset.disabled = false;
    await refresh().catch(() => undefined);
  }
}

/** @param {SubmitEvent} event */
async function onLogin(event) {
  event.preventDefault();
  const form = /** @type {HTMLFormElement} */ (event.currentTarget);
  const fieldset = /** @type {HTMLFieldSetElement} */ (form.querySelector('fieldset'));
  const fields = new FormData(form);
  fieldset.disabled = true;
  try {
    const { status, data } = await api('POST', '/api/login', { email: fields.get('email'), password: fields.get('password') });
    if (status === 200) {
      localStorage.setItem(SESSION_KEY, JSON.stringify({ token: data.token }));
      await enterBoard();
    } else {
      say(status === 429 ? 'Too many attempts — wait a minute' : 'Email or password is incorrect');
    }
  } catch {
    say('Network interrupted — please try again');
  } finally {
    fieldset.disabled = false;
  }
}

async function enterBoard() {
  const { status, data } = await api('GET', '/api/me');
  if (status !== 200 || !data) return show('login');
  $('[data-testid="who"]').textContent = `${data.name} · ${data.tenant.name}`;
  document.body.dataset.tenant = data.tenant.id;
  show('board');
  await refresh();
}

async function boot() {
  $('[data-form="login"]').addEventListener('submit', (e) => void onLogin(/** @type {SubmitEvent} */ (e)));
  $('[data-form="record"]').addEventListener('submit', (e) => void onRecord(/** @type {SubmitEvent} */ (e)));
  $('[data-action="logout"]').addEventListener('click', async () => {
    await api('POST', '/api/logout').catch(() => undefined);
    localStorage.removeItem(SESSION_KEY);
    show('login');
  });
  for (const fs of document.querySelectorAll('fieldset')) fs.disabled = false;
  document.documentElement.dataset.hydrated = 'true';
  if (readSession()) await enterBoard().catch(() => show('login'));
  else show('login');
}

void boot();
