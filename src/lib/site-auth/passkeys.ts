import "server-only";

import { randomBytes, randomUUID } from "node:crypto";

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";

import { consumeAuthTransaction, createAuthTransaction } from "@/db/site-auth";
import {
  createUserPasskey,
  findSitePasskeyByCredentialId,
  listUserPasskeys,
  recordPasskeyAssertion,
  type StoredPasskey,
} from "@/db/user-passkeys";
import { sha256Bytes } from "@/lib/auth";
import { toPhiRecord } from "@/lib/helpers/record";
import { normalizeAuthNextPath, PHI_PASSKEY_FLAGS } from "@/lib/site-auth/contracts";
import { resolvePasskeyRelyingParty, type PasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import {
  decryptAuthTransactionPayload,
  encryptAuthTransactionPayload,
} from "@/lib/site-auth/transaction-crypto";

/** How long a passkey challenge lives, and how long the browser is told the ceremony may take. */
export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000;

const PASSKEY_PAYLOAD_VERSION = 1;
const PASSKEY_LABEL_MAX_LENGTH = 128;

/**
 * What a challenge was issued for. A challenge answers only the ceremony it was issued for: a sign-in
 * challenge cannot finish a registration, nor a second-factor challenge somebody else's sign-in.
 */
export type PasskeyCeremony = "password-reset" | "register" | "second-factor" | "sign-in";

export type PasskeyErrorCode =
  | "invalid_response"
  | "challenge_invalid"
  | "credential_unknown"
  | "credential_exists"
  | "relying_party_changed"
  | "no_passkey"
  | "verification_failed";

/** A refusal the routes answer with its code; nothing here names more than the code says. */
export class PasskeyError extends Error {
  constructor(readonly code: PasskeyErrorCode, readonly detail?: string) {
    super(code);
    this.name = "PasskeyError";
  }
}

export type PasskeySite = { id: number; name: string; publicBaseUrl: string };

/** A passkey as its owner is shown it. */
export function serializePasskey(passkey: StoredPasskey, relyingParty: PasskeyRelyingParty) {
  return {
    id: passkey.id,
    label: passkey.label,
    createdAt: passkey.createdAt,
    lastUsedAt: passkey.lastUsedAt,
    flags: passkey.flags | (passkey.rpId === relyingParty.rpId ? 0 : PHI_PASSKEY_FLAGS.otherDomain),
    transports: passkey.transports,
  };
}

/** A label as typed, trimmed; `null` for one that is empty or too long. */
export function normalizePasskeyLabel(value: unknown) {
  if (typeof value !== "string") return null;
  const label = value.trim().replace(/\s+/gu, " ");
  return label && label.length <= PASSKEY_LABEL_MAX_LENGTH ? label : null;
}

type PasskeyPayload = {
  version: number;
  ceremony: PasskeyCeremony;
  challenge: string;
  sessionId: string | null;
  userHandle: string | null;
};

async function issueChallenge(input: {
  siteId: number;
  ceremony: PasskeyCeremony;
  challenge: string;
  userId: number | null;
  sessionId: string | null;
  userHandle: string | null;
  nextPath: string;
}) {
  const payload: PasskeyPayload = {
    version: PASSKEY_PAYLOAD_VERSION,
    ceremony: input.ceremony,
    challenge: input.challenge,
    sessionId: input.sessionId,
    userHandle: input.userHandle,
  };
  const encrypted = encryptAuthTransactionPayload(payload);
  await createAuthTransaction({
    id: randomUUID(),
    siteId: input.siteId,
    providerInstallationKey: null,
    userId: input.userId,
    methodKey: "passkey",
    stage: input.ceremony === "second-factor"
      ? "second-factor"
      : input.ceremony === "password-reset" ? "recovery" : "primary",
    stateHash: sha256Bytes(input.challenge),
    nonceHash: null,
    payloadCiphertext: encrypted.ciphertext,
    payloadIv: encrypted.iv,
    payloadAuthTag: encrypted.authTag,
    nextPath: normalizeAuthNextPath(input.nextPath),
    expiresAt: new Date(Date.now() + PASSKEY_CHALLENGE_TTL_MS).toISOString(),
    consumedAt: null,
  });
}

function readBase64Url(value: unknown) {
  return typeof value === "string" && /^[A-Za-z0-9_-]+$/u.test(value) ? value : null;
}

/** The challenge the browser signed, read from its client data; `null` where there is none to read. */
function readSignedChallenge(response: Record<string, unknown>) {
  const clientDataJSON = readBase64Url(toPhiRecord(response.response).clientDataJSON);
  if (!clientDataJSON) return null;
  try {
    const clientData = toPhiRecord(JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")));
    return readBase64Url(clientData.challenge);
  } catch {
    return null;
  }
}

/**
 * The credential response as the browser serialized it (`PublicKeyCredential.toJSON()`), checked for
 * the fields every ceremony reads before anything is looked up by them.
 */
function readCredentialResponse(value: unknown, fields: readonly string[]) {
  const response = toPhiRecord(value);
  const inner = toPhiRecord(response.response);
  const id = readBase64Url(response.id);
  if (
    !id ||
    response.rawId !== id ||
    response.type !== "public-key" ||
    fields.some((field) => !readBase64Url(inner[field]))
  ) {
    throw new PasskeyError("invalid_response");
  }
  return { response, id };
}

/**
 * Spends the challenge the response was signed over: one conditional update, so a response replayed,
 * late, or raced against itself finds nothing. Spent before the signature is checked -- a challenge is
 * good for one attempt, not one success.
 */
async function redeemChallenge(input: {
  siteId: number;
  response: Record<string, unknown>;
  ceremony: PasskeyCeremony;
}) {
  const challenge = readSignedChallenge(input.response);
  if (!challenge) {
    throw new PasskeyError("invalid_response");
  }
  const transaction = await consumeAuthTransaction(input.siteId, sha256Bytes(challenge));
  if (!transaction || transaction.methodKey !== "passkey") {
    throw new PasskeyError("challenge_invalid");
  }
  const payload = toPhiRecord(decryptAuthTransactionPayload({
    ciphertext: transaction.payloadCiphertext,
    iv: transaction.payloadIv,
    authTag: transaction.payloadAuthTag,
  }));
  if (
    payload.version !== PASSKEY_PAYLOAD_VERSION ||
    payload.ceremony !== input.ceremony ||
    payload.challenge !== challenge
  ) {
    throw new PasskeyError("challenge_invalid");
  }
  return {
    challenge,
    userId: transaction.userId,
    nextPath: transaction.nextPath,
    sessionId: typeof payload.sessionId === "string" ? payload.sessionId : null,
    userHandle: typeof payload.userHandle === "string" ? payload.userHandle : null,
  };
}

function readStoredFlags(deviceType: string, backedUp: boolean) {
  return (deviceType === "multiDevice" ? PHI_PASSKEY_FLAGS.backupEligible : 0) |
    (backedUp ? PHI_PASSKEY_FLAGS.backedUp : 0);
}

/**
 * Options for `navigator.credentials.create()`: a discoverable credential with user verification, any
 * attestation the authenticator likes (none is asked for), and the person's passkeys for this host
 * excluded so the same authenticator is not registered twice. The user handle is the one the person's
 * earlier passkeys on this Site carry, so an authenticator replaces its own entry instead of adding one.
 */
export async function createPasskeyRegistrationOptions(input: {
  site: PasskeySite;
  session: { id: string; userId: number };
  userName: string;
  userDisplayName: string;
}) {
  const relyingParty = resolvePasskeyRelyingParty(input.site.publicBaseUrl);
  const existing = await listUserPasskeys(input.session.userId, input.site.id);
  const userHandle = existing[0]?.userHandle ?? randomBytes(32).toString("base64url");
  const options = await generateRegistrationOptions({
    rpName: input.site.name,
    rpID: relyingParty.rpId,
    userName: input.userName,
    userDisplayName: input.userDisplayName,
    userID: new Uint8Array(Buffer.from(userHandle, "base64url")),
    challenge: new Uint8Array(randomBytes(32)),
    timeout: PASSKEY_CHALLENGE_TTL_MS,
    attestationType: "none",
    excludeCredentials: existing
      .filter((passkey) => passkey.rpId === relyingParty.rpId)
      .map((passkey) => ({ id: passkey.credentialId, transports: passkey.transports })),
    authenticatorSelection: {
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    },
  });
  await issueChallenge({
    siteId: input.site.id,
    ceremony: "register",
    challenge: options.challenge,
    userId: input.session.userId,
    sessionId: input.session.id,
    userHandle,
    nextPath: "/",
  });
  return options;
}

export async function verifyPasskeyRegistration(input: {
  site: PasskeySite;
  session: { id: string; userId: number };
  response: unknown;
  label: string;
}) {
  const relyingParty = resolvePasskeyRelyingParty(input.site.publicBaseUrl);
  const { response } = readCredentialResponse(input.response, ["clientDataJSON", "attestationObject"]);
  const redeemed = await redeemChallenge({ siteId: input.site.id, response, ceremony: "register" });
  if (
    redeemed.sessionId !== input.session.id ||
    redeemed.userId !== input.session.userId ||
    !redeemed.userHandle
  ) {
    throw new PasskeyError("challenge_invalid");
  }
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response: response as unknown as RegistrationResponseJSON,
      expectedChallenge: redeemed.challenge,
      expectedOrigin: relyingParty.origin,
      expectedRPID: relyingParty.rpId,
      requireUserPresence: true,
      requireUserVerification: true,
    });
  } catch (error) {
    throw new PasskeyError("verification_failed", error instanceof Error ? error.message : undefined);
  }
  if (!verified.verified) {
    throw new PasskeyError("verification_failed");
  }
  const info = verified.registrationInfo;
  const transports = toPhiRecord(response.response).transports;
  const stored = await createUserPasskey({
    userId: input.session.userId,
    siteId: input.site.id,
    label: input.label,
    credentialId: Buffer.from(info.credential.id, "base64url"),
    rpId: relyingParty.rpId,
    publicKey: info.credential.publicKey,
    userHandle: redeemed.userHandle,
    signCount: info.credential.counter,
    transports: Array.isArray(transports)
      ? transports.filter((entry): entry is string => typeof entry === "string").slice(0, 8)
      : [],
    flags: readStoredFlags(info.credentialDeviceType, info.credentialBackedUp),
    aaguid: info.aaguid,
  });
  if (!stored) {
    throw new PasskeyError("credential_exists");
  }
  return {
    passkey: serializePasskey(stored.passkey, relyingParty),
    /** Issued with the person's first passkey where they had no recovery codes left; else `null`. */
    recoveryCodes: stored.recoveryCodes,
  };
}

/**
 * Options for `navigator.credentials.get()` with user verification required. For a second factor and for a
 * password reset (`userId`: whose reset link it is) they name the person's passkeys for this host; for a
 * sign-in they name none, so the browser offers every passkey it holds for the host -- the request a
 * Conditional UI (autofill) sign-in is made with.
 */
export async function createPasskeyAuthenticationOptions(input: {
  site: PasskeySite;
  ceremony: "password-reset" | "second-factor" | "sign-in";
  session?: { id: string; userId: number };
  userId?: number;
  nextPath?: string;
}) {
  const relyingParty = resolvePasskeyRelyingParty(input.site.publicBaseUrl);
  let allowCredentials: { id: string; transports: string[] }[] | undefined;
  if (input.ceremony !== "sign-in") {
    const userId = input.ceremony === "second-factor" ? input.session?.userId : input.userId;
    if (!userId) {
      throw new PasskeyError("challenge_invalid");
    }
    allowCredentials = (await listUserPasskeys(userId, input.site.id))
      .filter((passkey) => passkey.rpId === relyingParty.rpId)
      .map((passkey) => ({ id: passkey.credentialId, transports: passkey.transports }));
    if (allowCredentials.length === 0) {
      throw new PasskeyError("no_passkey");
    }
  }
  const options = await generateAuthenticationOptions({
    rpID: relyingParty.rpId,
    allowCredentials,
    challenge: new Uint8Array(randomBytes(32)),
    timeout: PASSKEY_CHALLENGE_TTL_MS,
    userVerification: "required",
  });
  await issueChallenge({
    siteId: input.site.id,
    ceremony: input.ceremony,
    challenge: options.challenge,
    userId: input.session?.userId ?? input.userId ?? null,
    sessionId: input.session?.id ?? null,
    userHandle: null,
    nextPath: input.nextPath ?? "/",
  });
  return options;
}

/**
 * Checks an assertion and records it. For a second factor the passkey has to be the session's own
 * person's, for a password reset the reset link's (`userId`); for a sign-in it names the person, through the credential id and the user handle the
 * authenticator returned with it. Either way the passkey has to belong to the host the Site answers on
 * now, the signature has to verify over the spent challenge with user verification, and the signature
 * counter may not go backwards -- except that a counter that stays at 0 is what synced passkeys report.
 */
export async function verifyPasskeyAuthentication(input: {
  site: PasskeySite;
  ceremony: "password-reset" | "second-factor" | "sign-in";
  response: unknown;
  session?: { id: string; userId: number };
  userId?: number;
}) {
  const relyingParty = resolvePasskeyRelyingParty(input.site.publicBaseUrl);
  const { response, id } = readCredentialResponse(
    input.response,
    ["clientDataJSON", "authenticatorData", "signature"],
  );
  const redeemed = await redeemChallenge({ siteId: input.site.id, response, ceremony: input.ceremony });
  if (
    input.ceremony === "second-factor" &&
    (!input.session || redeemed.sessionId !== input.session.id || redeemed.userId !== input.session.userId)
  ) {
    throw new PasskeyError("challenge_invalid");
  }
  const passkey = await findSitePasskeyByCredentialId(input.site.id, Buffer.from(id, "base64url"));
  if (!passkey) {
    throw new PasskeyError("credential_unknown");
  }
  if (input.ceremony === "second-factor" && passkey.userId !== input.session?.userId) {
    throw new PasskeyError("credential_unknown");
  }
  if (input.ceremony === "password-reset" && (redeemed.userId !== input.userId || passkey.userId !== input.userId)) {
    throw new PasskeyError("credential_unknown");
  }
  if (input.ceremony === "sign-in") {
    // Nobody was named before the ceremony, so the authenticator has to name the account it signed for.
    const userHandle = readBase64Url(toPhiRecord(response.response).userHandle);
    if (!userHandle || userHandle !== passkey.userHandle) {
      throw new PasskeyError("credential_unknown");
    }
  }
  if (passkey.rpId !== relyingParty.rpId) {
    throw new PasskeyError("relying_party_changed");
  }
  let verified;
  try {
    verified = await verifyAuthenticationResponse({
      response: response as unknown as AuthenticationResponseJSON,
      expectedChallenge: redeemed.challenge,
      expectedOrigin: relyingParty.origin,
      expectedRPID: relyingParty.rpId,
      credential: {
        id: passkey.credentialId,
        publicKey: passkey.publicKey,
        counter: passkey.signCount,
        transports: passkey.transports,
      },
      requireUserVerification: true,
    });
  } catch (error) {
    throw new PasskeyError("verification_failed", error instanceof Error ? error.message : undefined);
  }
  if (!verified.verified) {
    throw new PasskeyError("verification_failed");
  }
  const info = verified.authenticationInfo;
  const recorded = await recordPasskeyAssertion({
    factorId: passkey.id,
    previousSignCount: passkey.signCount,
    signCount: info.newCounter,
    flags: readStoredFlags(info.credentialDeviceType, info.credentialBackedUp),
  });
  if (!recorded) {
    // Another assertion of the same passkey was recorded in between, against the same counter.
    throw new PasskeyError("verification_failed", "counter changed concurrently");
  }
  return { userId: passkey.userId, factorId: passkey.id, nextPath: redeemed.nextPath };
}
