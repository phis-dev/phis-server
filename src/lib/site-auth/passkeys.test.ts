import { createHash, randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSoftwareAuthenticator } from "../../../test/webauthn/software-authenticator";

vi.mock("server-only", () => ({}));

/*
 * Challenges and passkeys in memory, with the semantics the SQL has: a challenge is spent by one
 * conditional update that needs it unspent and unexpired, a passkey's counter by one that needs the
 * counter it was checked against.
 */
type Transaction = {
  siteId: number;
  stateHash: string;
  userId: number | null;
  methodKey: string;
  stage: string;
  payload: Buffer;
  nextPath: string;
  expiresAt: string;
  consumedAt: string | null;
};
type Passkey = {
  id: string;
  userId: number;
  siteId: number;
  label: string;
  credentialId: string;
  rpId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  userHandle: string;
  signCount: number;
  transports: string[];
  flags: number;
  aaguid: string | null;
  createdAt: string;
  lastUsedAt: string | null;
};

const store = vi.hoisted(() => ({
  transactions: [] as Transaction[],
  passkeys: [] as Passkey[],
  /** Another assertion of the same passkey lands between this one's check and its record. */
  concurrentAssertion: false,
}));

vi.mock("@/lib/auth", () => ({
  sha256Bytes: (value: string) => createHash("sha256").update(value).digest(),
}));
vi.mock("@/lib/site-auth/transaction-crypto", () => ({
  encryptAuthTransactionPayload: (payload: Record<string, unknown>) => ({
    ciphertext: Buffer.from(JSON.stringify(payload)),
    iv: Buffer.alloc(12),
    authTag: Buffer.alloc(16),
  }),
  decryptAuthTransactionPayload: (input: { ciphertext: Buffer }) => JSON.parse(input.ciphertext.toString()),
}));
vi.mock("@/db/site-auth", () => ({
  createAuthTransaction: async (input: {
    siteId: number; stateHash: Buffer; userId: number | null; methodKey: string; stage: string;
    payloadCiphertext: Buffer; nextPath: string; expiresAt: string;
  }) => {
    store.transactions.push({
      siteId: input.siteId,
      stateHash: input.stateHash.toString("hex"),
      userId: input.userId,
      methodKey: input.methodKey,
      stage: input.stage,
      payload: input.payloadCiphertext,
      nextPath: input.nextPath,
      expiresAt: input.expiresAt,
      consumedAt: null,
    });
  },
  consumeAuthTransaction: async (siteId: number, stateHash: Buffer) => {
    const row = store.transactions.find((entry) =>
      entry.siteId === siteId &&
      entry.stateHash === stateHash.toString("hex") &&
      entry.consumedAt === null &&
      new Date(entry.expiresAt).getTime() > Date.now());
    if (!row) return null;
    row.consumedAt = new Date().toISOString();
    return {
      ...row,
      payloadCiphertext: row.payload,
      payloadIv: Buffer.alloc(12),
      payloadAuthTag: Buffer.alloc(16),
    };
  },
}));
vi.mock("@/db/user-passkeys", () => ({
  listUserPasskeys: async (userId: number, siteId: number) =>
    store.passkeys.filter((entry) => entry.userId === userId && entry.siteId === siteId),
  findSitePasskeyByCredentialId: async (siteId: number, credentialId: Buffer) =>
    store.passkeys.find((entry) =>
      entry.siteId === siteId && entry.credentialId === credentialId.toString("base64url")) ?? null,
  createUserPasskey: async (input: Omit<Passkey, "id" | "credentialId" | "createdAt" | "lastUsedAt"> & {
    credentialId: Buffer;
  }) => {
    const credentialId = input.credentialId.toString("base64url");
    if (store.passkeys.some((entry) => entry.credentialId === credentialId)) return null;
    const passkey: Passkey = {
      ...input,
      id: randomUUID(),
      credentialId,
      publicKey: new Uint8Array(input.publicKey),
      transports: [...input.transports],
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };
    store.passkeys.push(passkey);
    const first = store.passkeys.filter((entry) => entry.userId === input.userId && entry.siteId === input.siteId).length === 1;
    return { passkey, recoveryCodes: first ? ["AAAAA-BBBBB"] : null };
  },
  recordPasskeyAssertion: async (input: {
    factorId: string; previousSignCount: number; signCount: number; flags: number;
  }) => {
    const passkey = store.passkeys.find((entry) => entry.id === input.factorId);
    if (passkey && store.concurrentAssertion) {
      store.concurrentAssertion = false;
      passkey.signCount += 1;
    }
    if (!passkey || passkey.signCount !== input.previousSignCount) return false;
    passkey.signCount = input.signCount;
    passkey.flags = input.flags;
    passkey.lastUsedAt = new Date().toISOString();
    return true;
  },
}));

import { PHI_PASSKEY_FLAGS } from "./contracts";
import {
  createPasskeyAuthenticationOptions,
  createPasskeyRegistrationOptions,
  PASSKEY_CHALLENGE_TTL_MS,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
} from "./passkeys";

const site = { id: 7, name: "Example", publicBaseUrl: "https://example.test" };
const rpId = "example.test";
const origin = "https://example.test";
const alice = { id: "11111111-1111-4111-8111-111111111111", userId: 42 };
const bob = { id: "22222222-2222-4222-8222-222222222222", userId: 43 };

beforeEach(() => {
  store.transactions.length = 0;
  store.passkeys.length = 0;
  store.concurrentAssertion = false;
});

afterEach(() => {
  vi.useRealTimers();
});

async function registerPasskey(
  session = alice,
  authenticator = createSoftwareAuthenticator(),
  label = "Laptop",
) {
  const options = await createPasskeyRegistrationOptions({
    site,
    session,
    userName: "alice@example.test",
    userDisplayName: "alice@example.test",
  });
  const response = authenticator.register({
    rpId: options.rp.id!,
    challenge: options.challenge,
    origin,
    userHandle: options.user.id,
  });
  const { passkey, recoveryCodes } = await verifyPasskeyRegistration({ site, session, response, label });
  return { authenticator, passkey, recoveryCodes, options };
}

async function signIn(authenticator: ReturnType<typeof createSoftwareAuthenticator>, nextPath = "/") {
  const options = await createPasskeyAuthenticationOptions({ site, ceremony: "sign-in", nextPath });
  return verifyPasskeyAuthentication({
    site,
    ceremony: "sign-in",
    response: authenticator.assert({ rpId, challenge: options.challenge, origin }),
  });
}

describe("passkey registration", () => {
  it("asks for a discoverable, user-verified credential for the Site's host", async () => {
    const options = await createPasskeyRegistrationOptions({
      site,
      session: alice,
      userName: "alice@example.test",
      userDisplayName: "Alice",
    });
    expect(options.rp).toEqual({ id: rpId, name: "Example" });
    expect(options.user.name).toBe("alice@example.test");
    expect(options.attestation).toBe("none");
    expect(options.timeout).toBe(PASSKEY_CHALLENGE_TTL_MS);
    expect(options.authenticatorSelection).toMatchObject({
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    });
    expect(options.excludeCredentials).toEqual([]);
    // The challenge is stored as its hash only, bound to the session that asked.
    expect(store.transactions).toHaveLength(1);
    expect(store.transactions[0]).toMatchObject({ userId: 42, methodKey: "passkey", stage: "primary" });
    expect(store.transactions[0]!.stateHash).toBe(createHash("sha256").update(options.challenge).digest("hex"));
  });

  it("stores a verified credential with its counter, transports and backup flags", async () => {
    const { passkey } = await registerPasskey(alice, createSoftwareAuthenticator({ synced: true }));
    expect(passkey).toMatchObject({
      label: "Laptop",
      flags: PHI_PASSKEY_FLAGS.backupEligible | PHI_PASSKEY_FLAGS.backedUp,
      transports: ["internal", "hybrid"],
    });
    expect(store.passkeys).toHaveLength(1);
    expect(store.passkeys[0]).toMatchObject({ userId: 42, siteId: 7, rpId, signCount: 0 });
  });

  it("excludes the person's passkeys and keeps their user handle for the next one", async () => {
    const first = await registerPasskey();
    const options = await createPasskeyRegistrationOptions({
      site,
      session: alice,
      userName: "alice@example.test",
      userDisplayName: "Alice",
    });
    expect(options.excludeCredentials).toEqual([{ id: first.authenticator.id, transports: ["internal", "hybrid"], type: "public-key" }]);
    expect(options.user.id).toBe(first.options.user.id);
  });

  it("hands on the recovery codes the store issued with the first passkey, and none after", async () => {
    expect((await registerPasskey()).recoveryCodes).toEqual(["AAAAA-BBBBB"]);
    expect((await registerPasskey()).recoveryCodes).toBeNull();
  });

  it("refuses the same credential twice", async () => {
    const { authenticator } = await registerPasskey();
    await expect(registerPasskey(alice, authenticator)).rejects.toMatchObject({ code: "credential_exists" });
  });

  it("refuses a registration without user verification", async () => {
    await expect(registerPasskey(alice, createSoftwareAuthenticator({ userVerified: false })))
      .rejects.toMatchObject({ code: "verification_failed" });
    expect(store.passkeys).toHaveLength(0);
  });

  it("refuses a response signed for another origin", async () => {
    const options = await createPasskeyRegistrationOptions({
      site, session: alice, userName: "a", userDisplayName: "a",
    });
    const response = createSoftwareAuthenticator().register({
      rpId, challenge: options.challenge, origin: "https://evil.test", userHandle: options.user.id,
    });
    await expect(verifyPasskeyRegistration({ site, session: alice, response, label: "x" }))
      .rejects.toMatchObject({ code: "verification_failed" });
  });

  it("answers a registration challenge once, and only for the session that asked", async () => {
    const authenticator = createSoftwareAuthenticator();
    const options = await createPasskeyRegistrationOptions({
      site, session: alice, userName: "a", userDisplayName: "a",
    });
    const response = authenticator.register({ rpId, challenge: options.challenge, origin, userHandle: options.user.id });
    await expect(verifyPasskeyRegistration({ site, session: bob, response, label: "x" }))
      .rejects.toMatchObject({ code: "challenge_invalid" });
    // Spent by the refused attempt: a challenge is good for one try, not one success.
    await expect(verifyPasskeyRegistration({ site, session: alice, response, label: "x" }))
      .rejects.toMatchObject({ code: "challenge_invalid" });
  });

  it("refuses an expired challenge", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const authenticator = createSoftwareAuthenticator();
    const options = await createPasskeyRegistrationOptions({
      site, session: alice, userName: "a", userDisplayName: "a",
    });
    vi.setSystemTime(Date.now() + PASSKEY_CHALLENGE_TTL_MS + 1);
    const response = authenticator.register({ rpId, challenge: options.challenge, origin, userHandle: options.user.id });
    await expect(verifyPasskeyRegistration({ site, session: alice, response, label: "x" }))
      .rejects.toMatchObject({ code: "challenge_invalid" });
  });

  it("refuses a malformed response before looking anything up", async () => {
    await expect(verifyPasskeyRegistration({ site, session: alice, response: { id: "x" }, label: "x" }))
      .rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("passkey as a second factor", () => {
  async function challenge(session = alice) {
    return createPasskeyAuthenticationOptions({ site, ceremony: "second-factor", session });
  }

  it("names the person's passkeys for this host and requires user verification", async () => {
    const { authenticator } = await registerPasskey();
    store.passkeys.push({ ...store.passkeys[0]!, id: randomUUID(), credentialId: "c3RhbGU", rpId: "old.example.test" });
    const options = await challenge();
    expect(options.rpId).toBe(rpId);
    expect(options.userVerification).toBe("required");
    expect(options.allowCredentials).toEqual([{ id: authenticator.id, type: "public-key", transports: ["internal", "hybrid"] }]);
    expect(store.transactions.at(-1)).toMatchObject({ stage: "second-factor", userId: 42 });
  });

  it("has nothing to offer a person without a passkey", async () => {
    await expect(challenge()).rejects.toMatchObject({ code: "no_passkey" });
  });

  it("accepts the person's own passkey", async () => {
    const { authenticator } = await registerPasskey();
    const options = await challenge();
    const result = await verifyPasskeyAuthentication({
      site,
      ceremony: "second-factor",
      session: alice,
      response: authenticator.assert({ rpId, challenge: options.challenge, origin }),
    });
    expect(result.userId).toBe(42);
    expect(store.passkeys[0]!.signCount).toBe(1);
    expect(store.passkeys[0]!.lastUsedAt).not.toBeNull();
  });

  it("refuses somebody else's passkey", async () => {
    const { authenticator } = await registerPasskey(bob);
    await registerPasskey(alice);
    const options = await challenge(alice);
    await expect(verifyPasskeyAuthentication({
      site,
      ceremony: "second-factor",
      session: alice,
      response: authenticator.assert({ rpId, challenge: options.challenge, origin }),
    })).rejects.toMatchObject({ code: "credential_unknown" });
  });

  it("does not let a sign-in challenge answer a second factor, nor another session's", async () => {
    const { authenticator } = await registerPasskey();
    const signInOptions = await createPasskeyAuthenticationOptions({ site, ceremony: "sign-in" });
    await expect(verifyPasskeyAuthentication({
      site, ceremony: "second-factor", session: alice,
      response: authenticator.assert({ rpId, challenge: signInOptions.challenge, origin }),
    })).rejects.toMatchObject({ code: "challenge_invalid" });

    const options = await challenge(alice);
    await expect(verifyPasskeyAuthentication({
      site, ceremony: "second-factor", session: { ...alice, id: bob.id },
      response: authenticator.assert({ rpId, challenge: options.challenge, origin }),
    })).rejects.toMatchObject({ code: "challenge_invalid" });
  });

  it("refuses a passkey registered for the host the Site has left", async () => {
    const { authenticator } = await registerPasskey();
    const options = await challenge();
    store.passkeys[0]!.rpId = "old.example.test";
    await expect(verifyPasskeyAuthentication({
      site, ceremony: "second-factor", session: alice,
      response: authenticator.assert({ rpId, challenge: options.challenge, origin }),
    })).rejects.toMatchObject({ code: "relying_party_changed" });
  });
});

describe("passwordless sign-in", () => {
  it("asks for any passkey of the host, for the Conditional UI", async () => {
    const options = await createPasskeyAuthenticationOptions({ site, ceremony: "sign-in", nextPath: "/app" });
    expect(options.allowCredentials).toBeUndefined();
    expect(options.userVerification).toBe("required");
    expect(store.transactions[0]).toMatchObject({ stage: "primary", userId: null, nextPath: "/app" });
  });

  it("names the account the passkey belongs to, and where to go", async () => {
    const { authenticator } = await registerPasskey();
    expect(await signIn(authenticator, "/app/profile")).toMatchObject({ userId: 42, nextPath: "/app/profile" });
  });

  it("refuses an assertion without the user handle, or with another one", async () => {
    const { authenticator } = await registerPasskey();
    for (const userHandle of [null, Buffer.from("someone-else").toString("base64url")]) {
      const options = await createPasskeyAuthenticationOptions({ site, ceremony: "sign-in" });
      await expect(verifyPasskeyAuthentication({
        site, ceremony: "sign-in",
        response: authenticator.assert({ rpId, challenge: options.challenge, origin, userHandle }),
      })).rejects.toMatchObject({ code: "credential_unknown" });
    }
  });

  it("refuses a passkey nobody registered", async () => {
    await expect(signIn(createSoftwareAuthenticator())).rejects.toMatchObject({ code: "credential_unknown" });
  });

  it("refuses a replayed assertion: the challenge is spent", async () => {
    const { authenticator } = await registerPasskey();
    const options = await createPasskeyAuthenticationOptions({ site, ceremony: "sign-in" });
    const response = authenticator.assert({ rpId, challenge: options.challenge, origin });
    await verifyPasskeyAuthentication({ site, ceremony: "sign-in", response });
    await expect(verifyPasskeyAuthentication({ site, ceremony: "sign-in", response }))
      .rejects.toMatchObject({ code: "challenge_invalid" });
  });

  it("refuses an assertion without user verification", async () => {
    const { authenticator } = await registerPasskey();
    authenticator.userVerified = false;
    await expect(signIn(authenticator)).rejects.toMatchObject({ code: "verification_failed" });
    authenticator.userVerified = true;
    await expect(signIn(authenticator)).resolves.toMatchObject({ userId: 42 });
  });
});

describe("signature counter", () => {
  it("stores the counter each assertion reports", async () => {
    const { authenticator } = await registerPasskey();
    await signIn(authenticator);
    await signIn(authenticator);
    expect(store.passkeys[0]!.signCount).toBe(2);
  });

  it("refuses a counter that went backwards, the mark of a cloned authenticator", async () => {
    const { authenticator } = await registerPasskey();
    await signIn(authenticator);
    store.passkeys[0]!.signCount = 5;
    await expect(signIn(authenticator)).rejects.toMatchObject({ code: "verification_failed" });
    expect(store.passkeys[0]!.signCount).toBe(5);
  });

  it("accepts a counter that stays at 0, as synced passkeys report", async () => {
    const { authenticator } = await registerPasskey(alice, createSoftwareAuthenticator({ synced: true, counter: null }));
    await signIn(authenticator);
    await signIn(authenticator);
    expect(store.passkeys[0]!.signCount).toBe(0);
  });

  it("refuses the assertion that loses a race for the same stored counter", async () => {
    const { authenticator } = await registerPasskey();
    store.concurrentAssertion = true;
    await expect(signIn(authenticator)).rejects.toMatchObject({ code: "verification_failed" });
    expect(store.passkeys[0]!.signCount).toBe(1);
  });
});
