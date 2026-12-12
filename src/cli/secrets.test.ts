import { describe, expect, it } from "vitest";

import type { PhisConfig } from "../lib/config-core.ts";
import { readPhiSecretKeyring } from "../lib/secrets/crypto.ts";
import { redactConfigText } from "../lib/config-redaction.ts";
import { rotatePhisSecretKey } from "./secrets.mts";

/** `phis secret rotate-key` on a configuration held in memory: what it writes, and what it keeps. */
function io(initial: PhisConfig) {
  let config = initial;
  return {
    read: () => config,
    write: (next: PhisConfig) => { config = next; },
    path: "/srv/phis/config/phis-runtime.json",
    get config() { return config; },
  };
}

describe("phis secret rotate-key", () => {
  it("makes a new current key above every version and keeps the old one as previous", () => {
    const file = io({ api: { internalToken: "t" }, secrets: { encryptionKey: "a".repeat(64), encryptionKeyVersion: 1 } } as PhisConfig);
    const first = rotatePhisSecretKey(file);
    expect(first.data).toMatchObject({ keyVersion: 2, previousVersions: [1] });
    expect(file.config.api).toEqual({ internalToken: "t" });
    expect(file.config.secrets?.encryptionKey).toMatch(/^[0-9a-f]{64}$/u);
    expect(file.config.secrets?.encryptionKey).not.toBe("a".repeat(64));
    expect(file.config.secrets?.previousKeys).toEqual([{ version: 1, encryptionKey: "a".repeat(64) }]);

    const secondKey = file.config.secrets!.encryptionKey!;
    rotatePhisSecretKey(file);
    const keyring = readPhiSecretKeyring(file.config.secrets)!;
    expect(keyring.current.version).toBe(3);
    expect(keyring.previous).toEqual([{ version: 1, keyHex: "a".repeat(64) }, { version: 2, keyHex: secondKey }]);
  });

  it("says nothing of a key in what it reports, and the Infrastructure panel redacts the previous keys", () => {
    const file = io({ secrets: { encryptionKey: "b".repeat(64), encryptionKeyVersion: 2 } } as PhisConfig);
    const result = rotatePhisSecretKey(file);
    const reported = JSON.stringify(result);
    expect(reported).not.toContain("b".repeat(64));
    expect(reported).not.toContain(file.config.secrets!.encryptionKey!);
    const shown = redactConfigText(JSON.stringify(file.config));
    expect(shown).not.toContain("b".repeat(64));
    expect(shown).not.toContain(file.config.secrets!.encryptionKey!);
  });

  it("refuses a configuration without a key", () => {
    expect(() => rotatePhisSecretKey(io({} as PhisConfig))).toThrow(/init-key/u);
  });
});
