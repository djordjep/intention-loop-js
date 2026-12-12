// Thin adapter: app/ depends on the generic trace protocol in harness/logger,
// never the other way round (ADR-002).
export { configureTrace, currentTrace, emit, processIdentity, withCorrelation } from '../harness/logger/index.ts';
export { CORRELATION_HEADER, INTENTION_HEADER, RUN_HEADER, traced } from '../harness/logger/http.ts';
export { traceDb, type TracedDb } from '../harness/logger/sqlite.ts';
