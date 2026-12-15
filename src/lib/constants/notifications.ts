/*
 * The outbox's vocabulary that `phis maintain` needs as well (`src/db/maintenance.mts`), kept free of
 * `server-only` for it; the outbox itself is `src/db/notifications.ts`.
 */

/**
 * Bit 1: the row was settled without being sent, because by the time it was due nobody wanted it.
 *
 * Somebody unsubscribing between the enqueue and the drain is the expected case, not a delivery failure.
 * Counting it as one would have an operator chasing a broken address that never existed, and counting it
 * as a send would record a mail nobody received.
 */
export const PHI_NOTIFICATION_FLAG_DROPPED = 1 << 1;

/** How often one row is tried before it is left alone. A bad address must not be retried forever. */
export const PHI_NOTIFICATION_MAX_ATTEMPTS = 8;
