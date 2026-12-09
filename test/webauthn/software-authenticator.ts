import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

import { isoCBOR } from "@simplewebauthn/server/helpers";

/**
 * A WebAuthn authenticator in software, for tests: an ES256 key pair, a credential id, and a signature
 * counter, producing the JSON a browser hands over from `navigator.credentials.create()` and `.get()`.
 * Attestation is `none`, as the server asks for.
 */
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;
const FLAG_AT = 0x40;

function sha256(value: Uint8Array | string) {
  return createHash("sha256").update(value).digest();
}

function counterBytes(counter: number) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(counter);
  return buffer;
}

export type SoftwareAuthenticatorOptions = {
  /** Whether the authenticator verifies the user (PIN, biometrics); the server requires it. */
  userVerified?: boolean;
  /** A synced passkey: backup eligible and backed up. */
  synced?: boolean;
  /** The counter the next ceremony starts from; `null` keeps it at 0 for good, as synced passkeys do. */
  counter?: number | null;
};

export function createSoftwareAuthenticator(options: SoftwareAuthenticatorOptions = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = randomBytes(16);
  const id = credentialId.toString("base64url");
  const fixedCounter = options.counter === null;
  let counter = options.counter ?? 0;
  let userHandle: string | null = null;
  let userVerified = options.userVerified !== false;

  const flags = (extra: number) =>
    FLAG_UP |
    (userVerified ? FLAG_UV : 0) |
    (options.synced ? FLAG_BE | FLAG_BS : 0) |
    extra;

  const clientData = (type: string, challenge: string, origin: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), "utf8");

  return {
    id,
    get counter() {
      return counter;
    },
    set counter(value: number) {
      counter = value;
    },
    get userHandle() {
      return userHandle;
    },
    /** Whether the next ceremony verifies the user. */
    set userVerified(value: boolean) {
      userVerified = value;
    },

    /** The `RegistrationResponseJSON` for creation options, signed for `origin`. */
    register(input: { rpId: string; challenge: string; origin: string; userHandle: string }) {
      userHandle = input.userHandle;
      const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
        [-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
      ]));
      const idLength = Buffer.alloc(2);
      idLength.writeUInt16BE(credentialId.length);
      const authData = Buffer.concat([
        sha256(input.rpId),
        Buffer.from([flags(FLAG_AT)]),
        counterBytes(counter),
        Buffer.alloc(16),
        idLength,
        credentialId,
        Buffer.from(cose),
      ]);
      const attestationObject = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, string>>([
        ["fmt", "none"],
        ["attStmt", new Map<string, string>()],
        ["authData", new Uint8Array(authData)],
      ]));
      return {
        id,
        rawId: id,
        type: "public-key",
        response: {
          clientDataJSON: clientData("webauthn.create", input.challenge, input.origin).toString("base64url"),
          attestationObject: Buffer.from(attestationObject).toString("base64url"),
          transports: ["internal", "hybrid"],
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },

    /** The `AuthenticationResponseJSON` for request options; the counter moves on unless it is fixed. */
    assert(input: { rpId: string; challenge: string; origin: string; userHandle?: string | null }) {
      if (!fixedCounter) {
        counter += 1;
      }
      const authData = Buffer.concat([sha256(input.rpId), Buffer.from([flags(0)]), counterBytes(counter)]);
      const clientDataJSON = clientData("webauthn.get", input.challenge, input.origin);
      const signature = sign("sha256", Buffer.concat([authData, sha256(clientDataJSON)]), privateKey as KeyObject);
      const handle = input.userHandle === undefined ? userHandle : input.userHandle;
      return {
        id,
        rawId: id,
        type: "public-key",
        response: {
          clientDataJSON: clientDataJSON.toString("base64url"),
          authenticatorData: authData.toString("base64url"),
          signature: signature.toString("base64url"),
          ...(handle ? { userHandle: handle } : {}),
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
  };
}
