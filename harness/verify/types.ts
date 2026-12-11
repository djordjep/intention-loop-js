import type { Page } from 'playwright';
import type { Budgets } from '../lib/config.ts';
import type { Span } from '../logger/index.ts';

export interface ApiResponse { status: number; data: any; headers: Headers; text: string }
export interface ApiOptions { token?: string; body?: unknown; raw?: string; headers?: Record<string, string>; signal?: AbortSignal }

export interface ScenarioContext {
  correlationId: string;
  intentionRef: string | undefined;
  baseUrl: string;
  vars: Record<string, string>;
  repoRoot: string;
  api(method: string, path: string, opts?: ApiOptions): Promise<ApiResponse>;
  /** Page in a fresh browser context whose requests all carry x-correlation-id. */
  page(): Promise<Page>;
  /** Extra tab in the same context (multi-tab misuse). */
  newPage(): Promise<Page>;
  /** DOM geometry at every configured viewport + CDP perf metrics, recorded as spans. */
  observe(page: Page, label: string): Promise<void>;
  /** Register a credential that must never appear in the correlation trace. */
  secret(value: string): void;
  /** Spans recorded so far under this scenario's correlation ID. */
  spans(): Span[];
  waitFor<T>(probe: () => Promise<T | undefined | false>, label: string, timeoutMs?: number): Promise<T>;
  log(message: string): void;
}

export interface Scenario {
  id: string;
  title: string;
  /** e.g. intention/001-retry-board.html#J1 or catalogs/misuse/double-submit */
  intention_ref?: string;
  browser?: boolean;
  budgets?: Partial<Budgets>;
  run(ctx: ScenarioContext): Promise<void>;
}
