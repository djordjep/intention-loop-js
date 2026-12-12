// Generic node:http wrapper: accepts or mints x-correlation-id, runs the
// handler inside AsyncLocalStorage, and emits request_in / request_out spans.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { emit, newRequestId, sanitizeCorrelationId, withCorrelation } from './index.ts';

export type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

export const CORRELATION_HEADER = 'x-correlation-id';
export const INTENTION_HEADER = 'x-intention-ref';
export const RUN_HEADER = 'x-run-id';

export function traced(handler: Handler, opts: { routeName?: (req: IncomingMessage) => string } = {}): Handler {
  return (req, res) => {
    const header = req.headers[CORRELATION_HEADER];
    const correlationId = sanitizeCorrelationId(Array.isArray(header) ? header[0] : header);
    const ref = req.headers[INTENTION_HEADER];
    const intentionRef = typeof ref === 'string' && /^[\w./#:-]{1,200}$/.test(ref) ? ref : undefined;
    const run = req.headers[RUN_HEADER];
    const runId = typeof run === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(run) ? run : undefined;
    res.setHeader(CORRELATION_HEADER, correlationId);
    return withCorrelation({ correlationId, source: 'http', requestId: newRequestId(), intentionRef, runId }, async () => {
      const started = performance.now();
      const name = opts.routeName?.(req) ?? `${req.method} ${(req.url ?? '/').split('?')[0]}`;
      emit({ kind: 'request_in', name, meta: { method: req.method } });
      res.on('finish', () => {
        emit({ kind: 'request_out', name, status: res.statusCode, duration_ms: performance.now() - started });
      });
      await handler(req, res);
    });
  };
}
