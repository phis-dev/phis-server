import { createHash } from "node:crypto";
import path from "node:path";

/**
 * Who may read and write a stage on Windows, the counterpart of the owners and modes the Debian package's
 * postinst sets (`chown phis:phis`, `chmod 0600` on the `.env` and the runtime file).
 *
 * Each stage's service runs as a virtual account of its own, `NT SERVICE\phis-<stage>`, which Windows
 * creates with the service and removes with it. Everything under `%ProgramData%` inherits read access for
 * every local user (and the right to create files), so the stage, which holds the Server Actions key, the
 * database password and the API tokens, is taken out of that inheritance: SYSTEM and the Administrators
 * keep full control, the stage's account may read and write it, as the phis account owns the stage on Linux, nobody else gets in. The
 * stage's log directory is closed the same way, and so is the media root, which is 0750 on Linux. The two
 * Site roots and npm's cache stay as readable as they are; the account only gets to write them.
 *
 * The account is named by its SID (`*S-1-5-80-...`), not by name: the name is the same in every language,
 * the SID spares icacls a lookup. Windows maps the SID of a service only once the service exists, though
 * -- icacls refuses it before `install` ("No mapping between account names and security IDs") -- so the
 * rules are applied after WinSW installed the service and before it starts. Before that, before the stage's
 * `.env` is written, the stage root is closed to SYSTEM and the Administrators alone
 * (`planPhiWindowsStageClosing`), so the new secrets are never readable by the other users in between.
 *
 * icacls changes a directory's inheritable entries and Windows carries them down to what is inside; files
 * a stage already holds keep only explicit entries, which `/reset` drops from the secrets.
 */

export const PHI_WINDOWS_SYSTEM_SID = "S-1-5-18";
export const PHI_WINDOWS_ADMINISTRATORS_SID = "S-1-5-32-544";

/**
 * The SID of a service's virtual account: `S-1-5-80-` and the SHA-1 of the service name in upper case,
 * as UTF-16LE, read as five little-endian 32-bit numbers. What `sc showsid <name>` prints.
 */
export function resolvePhiWindowsServiceSid(serviceName: string) {
  const digest = createHash("sha1").update(Buffer.from(serviceName.toUpperCase(), "utf16le")).digest();
  const parts: number[] = [];
  for (let offset = 0; offset < digest.length; offset += 4) parts.push(digest.readUInt32LE(offset));
  return `S-1-5-80-${parts.join("-")}`;
}

/** The virtual account a stage's service runs as, by name: `NT SERVICE\phis-<stage>`. */
export function resolvePhiWindowsServiceAccount(serviceName: string) {
  return { domain: "NT SERVICE", user: serviceName };
}

export type PhiWindowsStageAclInput = {
  serviceName: string;
  stageRoot: string;
  logDirectory: string;
  /** The media root: closed to other users, as its 0750 on Linux. */
  mediaDirectories: readonly string[];
  /** The Site roots and npm's cache: left readable, writable by the account. */
  sharedDirectories: readonly string[];
};

function grant(sid: string, rights: string, inherit = true) {
  return `*${sid}:${inherit ? "(OI)(CI)" : ""}${rights}`;
}

/**
 * Out of the inheritance, for SYSTEM, the Administrators and the account alone -- without an account, for
 * the first two alone; other explicit entries stay.
 */
function closed(directory: string, sid?: string, rights = "M") {
  return [
    directory, "/inheritance:r",
    "/grant:r", grant(PHI_WINDOWS_SYSTEM_SID, "F"),
    "/grant:r", grant(PHI_WINDOWS_ADMINISTRATORS_SID, "F"),
    ...(sid ? ["/grant:r", grant(sid, rights)] : []),
  ];
}

/**
 * The icacls call that closes a stage root before its `.env` is written: to SYSTEM and the Administrators
 * alone, which needs no service yet. What is then written there inherits that; the account is added by
 * `planPhiWindowsStageAcls` once the service exists. An account a stage already grants keeps its entry.
 */
export function planPhiWindowsStageClosing(stageRoot: string): string[] {
  return closed(stageRoot);
}

/**
 * The icacls call for the Caddy directory (`%ProgramData%\phis\caddy`): closed to all but SYSTEM, the
 * Administrators and Caddy's own account, which writes its certificates and their keys there.
 */
export function planPhiWindowsCaddyAcls(root: string, serviceName: string): string[] {
  return closed(root, resolvePhiWindowsServiceSid(serviceName), "M");
}

/**
 * The icacls calls for one stage, in order, each as its argument list. Every call can run again: `/grant:r`
 * replaces the account's entry rather than adding one, and `/inheritance:r` keeps explicit entries -- those
 * of the other stages on the media root among them.
 */
export function planPhiWindowsStageAcls(input: PhiWindowsStageAclInput): string[][] {
  const sid = resolvePhiWindowsServiceSid(input.serviceName);
  const config = path.win32.join(input.stageRoot, "config");
  return [
    closed(input.stageRoot, sid, "M"),
    // `/L`: the link to the package's `phis-config.json` is reset itself, not the file it leads to.
    [config, "/reset", "/T", "/C", "/L", "/Q"],
    [config, "/grant:r", grant(sid, "M")],
    [path.win32.join(input.stageRoot, ".env"), "/reset"],
    closed(input.logDirectory, sid, "M"),
    ...input.mediaDirectories.map((directory) => closed(directory, sid, "M")),
    ...input.sharedDirectories.map((directory) => [directory, "/grant:r", grant(sid, "M")]),
  ];
}
