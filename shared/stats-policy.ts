/** Shared ingestion budget and quiet client cooldown; no user identity is needed. */
export const STATS_INGEST_POLICY = {
  batches: 30,
  windowMs: 10 * 60_000,
  flushDelayMs: 30_000,
} as const;
