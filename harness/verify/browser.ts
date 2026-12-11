// Playwright + CDP probes: headless Chromium by default, or attach to an open
// debug Chrome when CDP_URL is set (chrome --remote-debugging-port=9222).
import { chromium, firefox, webkit, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright';

export interface BrowserHandle { browser: Browser; mode: 'launch' | 'cdp'; engine: string; version: string; close(): Promise<void> }

export async function openBrowser(): Promise<BrowserHandle> {
  const cdpUrl = process.env.CDP_URL;
  if (cdpUrl) {
    const browser = await chromium.connectOverCDP(cdpUrl);
    // Only close contexts we created; never the developer's own Chrome.
    return { browser, mode: 'cdp', engine: 'chromium', version: browser.version(), close: async () => { /* contexts closed per scenario */ } };
  }
  const engine = process.env.PW_BROWSER ?? 'chromium';
  const type = engine === 'firefox' ? firefox : engine === 'webkit' ? webkit : chromium;
  const browser = await type.launch({ headless: process.env.HEADED !== '1' });
  return { browser, mode: 'launch', engine, version: browser.version(), close: () => browser.close() };
}

export const LONG_TASK_INIT = `
  window.__ilLongTasks = [];
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__ilLongTasks.push(Math.round(e.duration)); })
      .observe({ type: 'longtask', buffered: true });
  } catch {}
`;

export interface Geometry {
  viewport: string;
  doc_overflow: boolean;
  overflow_nodes: number;
  clipped_nodes: number;
  overlapping_targets: number;
  small_targets: number;
  interactive_targets: number;
  samples: string[];
}

/** Runs inside the page: computed-geometry assertions independent of OS font rasterisation. */
export function measureGeometry(): Geometry {
  const vw = document.documentElement.clientWidth;
  const describe = (el: Element): string => {
    const h = el as HTMLElement;
    const cls = typeof h.className === 'string' && h.className.trim() ? `.${h.className.trim().split(/\s+/).join('.')}` : '';
    const data = h.dataset?.action ? `[data-action=${h.dataset.action}]` : h.dataset?.paymentId ? `[data-payment-id=${h.dataset.paymentId}]` : '';
    return `${el.tagName.toLowerCase()}${h.id ? `#${h.id}` : ''}${cls}${data}`;
  };
  const visible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0;
  };
  const scrollsX = (el: Element): boolean => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(p).overflowX)) return true;
    }
    return false;
  };
  const all = [...document.body.querySelectorAll('*')].filter(visible);
  const samples: string[] = [];
  const overflow = all.filter((el) => {
    const r = el.getBoundingClientRect();
    return (r.right > vw + 1 || r.left < -1) && !scrollsX(el) && getComputedStyle(el).position !== 'fixed';
  });
  overflow.slice(0, 3).forEach((el) => samples.push(`overflow:${describe(el)}`));
  const clipped = all.filter((el) => {
    const s = getComputedStyle(el);
    if (!/(hidden|clip)/.test(`${s.overflowX} ${s.overflowY}`)) return false;
    if (!el.textContent?.trim()) return false;
    return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
  });
  clipped.slice(0, 3).forEach((el) => samples.push(`clipped:${describe(el)}`));
  const targets = all.filter((el) => el.matches('a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button]'));
  let overlaps = 0;
  for (let i = 0; i < targets.length; i++) {
    for (let j = i + 1; j < targets.length; j++) {
      const a = targets[i] as Element;
      const b = targets[j] as Element;
      if (a.contains(b) || b.contains(a)) continue;
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (w > 1 && h > 1) {
        overlaps++;
        if (samples.length < 8) samples.push(`overlap:${describe(a)}~${describe(b)}`);
      }
    }
  }
  const small = targets.filter((el) => { const r = el.getBoundingClientRect(); return r.width < 24 || r.height < 24; }).length;
  return {
    viewport: `${vw}x${window.innerHeight}`,
    doc_overflow: document.documentElement.scrollWidth > vw + 1,
    overflow_nodes: overflow.length,
    clipped_nodes: clipped.length,
    overlapping_targets: overlaps,
    small_targets: small,
    interactive_targets: targets.length,
    samples,
  };
}

const METRICS = ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'LayoutCount', 'JSHeapUsedSize', 'Nodes', 'JSEventListeners', 'Documents'];

/** Enables CDP Performance domain at page creation so counters cover the whole page life; null on non-Chromium. */
export async function attachCdp(context: BrowserContext, page: Page): Promise<CDPSession | null> {
  if (context.browser()?.browserType().name() !== 'chromium') return null;
  const session = await context.newCDPSession(page);
  await session.send('Performance.enable', { timeDomain: 'timeTicks' });
  return session;
}

export async function cdpMetrics(session: CDPSession | null | undefined): Promise<Record<string, number> | null> {
  if (!session) return null;
  const { metrics } = await session.send('Performance.getMetrics');
  const picked: Record<string, number> = {};
  for (const m of metrics) {
    if (!METRICS.includes(m.name)) continue;
    // CDP reports *Duration in seconds.
    if (m.name.endsWith('Duration')) picked[`${m.name}_ms`] = Math.round(m.value * 1e6) / 1000;
    else picked[m.name] = m.value;
  }
  return picked;
}
