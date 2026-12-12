import { randomBytes } from "node:crypto";

/**
 * The root key the integration tests seal with, instead of the development installation's own.
 *
 * The tests write to the development database, and the development key may still be version 1 -- the
 * format before additional authenticated data, which seals nothing -- or be rotated while a test runs. A
 * key made for this run keeps every test independent of both, and of the operator's rotation steps.
 * Used through `vi.mock("@/lib/config", ...)` with `withPhiTestSecretKeys`.
 */
export const PHI_TEST_SECRET_CONFIG = Object.freeze({
  encryptionKey: randomBytes(32).toString("hex"),
  encryptionKeyVersion: 2,
});

/** `@/lib/config` with the test key in place of the configured one. */
export function withPhiTestSecretKeys<T extends { getPhisConfigSync: () => object }>(actual: T): T {
  const getPhisConfigSync = () => ({ ...actual.getPhisConfigSync(), secrets: { ...PHI_TEST_SECRET_CONFIG } });
  return { ...actual, getPhisConfigSync, getPhisConfig: async () => getPhisConfigSync() };
}
