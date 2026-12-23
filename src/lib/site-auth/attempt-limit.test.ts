import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ notify: vi.fn(), after: [] as Array<() => Promise<void>> }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/config", () => ({ getPhisConfigSync: () => ({}) }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));
vi.mock("@/lib/notifications/enqueue", () => ({ notifyPhiPerson: mocks.notify }));
vi.mock("next/server", async (actual) => ({
  ...(await actual<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => { mocks.after.push(task); },
}));

import {
  AUTH_ATTEMPTS_PER_MINUTE,
  checkAuthAddressLimit,
  checkAuthAttemptLimit,
  checkSecondFactorAttemptLimit,
  SECOND_FACTOR_ATTEMPTS_PER_HOUR,
} from "./attempt-limit";

function request(headers: Record<string, string> = {}) {
  return { headers: new Headers(headers) };
}

describe("checkAuthAttemptLimit", () => {
  it("lets the allowance through and refuses the guess after it, per subject", async () => {
    const key = `login:1:${Math.random()}`;
    for (let attempt = 0; attempt < AUTH_ATTEMPTS_PER_MINUTE; attempt += 1) {
      expect(await checkAuthAttemptLimit([key])).toBeNull();
    }
    expect(await checkAuthAttemptLimit([key])).toBeGreaterThan(0);
    // Another subject is another bucket: one account under attack does not lock the next one.
    expect(await checkAuthAttemptLimit([`login:1:${Math.random()}`])).toBeNull();
  });

  it("does not share one bucket among everybody when no address is known", async () => {
    const first = `verify:${Math.random()}`;
    const second = `verify:${Math.random()}`;
    for (let attempt = 0; attempt < AUTH_ATTEMPTS_PER_MINUTE; attempt += 1) {
      await checkAuthAttemptLimit([first]);
    }
    expect(await checkAuthAttemptLimit([first])).toBeGreaterThan(0);
    expect(await checkAuthAttemptLimit([second])).toBeNull();
  });
});

describe("checkAuthAddressLimit", () => {
  const from = (address: string) => request({ "x-forwarded-for": address });

  it("counts one client address, and another address has a bucket of its own", async () => {
    const subject = `passkey-login:${Math.random()}`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await checkAuthAddressLimit(from("203.0.113.7"), subject, 3)).toBeNull();
    }
    expect(await checkAuthAddressLimit(from("203.0.113.7"), subject, 3)).toBeGreaterThan(0);
    expect(await checkAuthAddressLimit(from("203.0.113.8"), subject, 3)).toBeNull();
  });

  it("limits nobody where no address is known, rather than everybody at once", async () => {
    const subject = `passkey-login:${Math.random()}`;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(await checkAuthAddressLimit(request(), subject, 1)).toBeNull();
    }
  });
});

describe("checkSecondFactorAttemptLimit", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps recovery codes apart and mails the account holder once when the hour is used up", async () => {
    vi.useFakeTimers();
    let sessions = 0;
    // A fresh session and a fresh minute per attempt, so only the hour counts.
    const attempt = async (methodKey: "totp" | "passkey" | "recovery-code") => {
      vi.advanceTimersByTime(61_000);
      sessions += 1;
      return checkSecondFactorAttemptLimit({ id: `s${sessions}`, siteId: 7, userId: 4242 }, methodKey);
    };
    for (let count = 0; count < SECOND_FACTOR_ATTEMPTS_PER_HOUR; count += 1) {
      expect(await attempt(count % 2 ? "passkey" : "totp")).toBeNull();
    }
    expect(mocks.after).toHaveLength(0);
    expect(await attempt("totp")).toBeGreaterThan(0);
    expect(await attempt("passkey")).toBeGreaterThan(0);
    expect(await attempt("recovery-code")).toBeNull();

    expect(mocks.after).toHaveLength(1);
    await mocks.after[0]!();
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith({
      siteId: 7,
      occasion: "second_factor_limit",
      recipient: { userId: 4242 },
    });
  });
});
