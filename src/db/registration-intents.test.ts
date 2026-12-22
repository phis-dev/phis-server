import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock("@/lib/db", () => ({
  getPool: () => ({ query: mocks.query }),
  withTransaction: (run: (client: { query: typeof mocks.query }) => unknown) => run({ query: mocks.query }),
}));

import {
  consumeRegistrationIntent,
  createRegistrationIntent,
  markRegistrationIntentExpired,
} from "./registration-intents";

/** The sealed password is only of use to a confirmation still to come, so every end of the wait drops it. */
describe("the sealed registration password", () => {
  beforeEach(() => {
    mocks.query.mockImplementation(async (sql: string) =>
      sql.includes("INSERT INTO") ? { rows: [{ id: 1 }] } : { rows: [], rowCount: 1 });
  });

  function expectPasswordCleared(status: number) {
    const call = mocks.query.mock.calls.find(([sql, params]) =>
      (sql as string).includes("UPDATE phis.registration_intents") && (params as unknown[]).includes(status));
    for (const column of ["password_ciphertext", "password_iv", "password_auth_tag"]) {
      expect(call?.[0]).toContain(`${column} = NULL`);
    }
  }

  it("is dropped when the intent is consumed", async () => {
    await consumeRegistrationIntent(1, 2);
    expectPasswordCleared(4);
  });

  it("is dropped when the intent expires", async () => {
    await markRegistrationIntentExpired(1);
    expectPasswordCleared(3);
  });

  it("is dropped when a newer request supersedes the intent", async () => {
    await createRegistrationIntent({ siteId: 1, email: "a@example.test", locale: "en" });
    expectPasswordCleared(2);
  });
});
