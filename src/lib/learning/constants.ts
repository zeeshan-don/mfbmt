/** Automatic processing attempts before an event needs an operator. */
export const MAX_LEARNING_ATTEMPTS = 5;

/** Backoff before a transiently failed event is retried. */
export const RETRY_BACKOFF_MS = 60_000;

/** How long one worker may hold an event before another may reclaim it. */
export const LEARNING_LEASE_MS = 120_000;

/** Events processed per drain pass (bounded execution). */
export const LEARNING_DRAIN_BATCH = 25;
