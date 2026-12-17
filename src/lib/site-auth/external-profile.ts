/**
 * What an external provider tells us about the person beyond who they are: a name and a picture.
 *
 * Pure mapping, no I/O. The identity (`ValidatedExternalIdentity`) decides who signs in; this only
 * names fields a sign-in may FILL when the stored one is empty, never overwrite (owner, 2026-12-16).
 *
 * - Google and Microsoft (OIDC): `given_name` / `family_name` are the first and last name.
 * - GitHub delivers one `name`: it is the display name and is never split.
 * - Apple sends the name only in the first callback's form body (`user` JSON).
 */

export type ExternalProfile = {
  firstName: string | null;
  lastName: string | null;
  displayName: string | null;
  /** An address the provider serves the picture from; fetched server-side, never linked to. */
  pictureUrl: string | null;
  /**
   * Microsoft only: the access token for Graph, present when the installation's scopes include
   * `User.Read`. Used for `/me` and `/me/photo/$value` after the login, held in memory and never
   * stored (`sanitizeStoredExternalProfile` drops it).
   */
  graphAccessToken: string | null;
};

const NAME_MAX_LENGTH = 128;

function text(value: unknown) {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/gu, " ").trim();
  return trimmed ? trimmed.slice(0, NAME_MAX_LENGTH) : null;
}

function pictureAddress(value: unknown) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    return new URL(trimmed).protocol === "https:" ? trimmed : null;
  } catch {
    return null;
  }
}

function emptyProfile(): ExternalProfile {
  return { firstName: null, lastName: null, displayName: null, pictureUrl: null, graphAccessToken: null };
}

export function hasExternalProfileData(profile: ExternalProfile | null | undefined) {
  return Boolean(
    profile && (profile.firstName || profile.lastName || profile.displayName || profile.pictureUrl ||
      profile.graphAccessToken),
  );
}

/** Apple's `user` form field: `{"name":{"firstName":"..","lastName":".."}}`, sent once. */
export function parseAppleUserParameter(value: unknown): { firstName: string | null; lastName: string | null } | null {
  if (typeof value !== "string" || !value.trim() || value.length > 4096) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    const name = parsed && typeof parsed === "object" ? (parsed as { name?: unknown }).name : null;
    if (!name || typeof name !== "object") return null;
    const firstName = text((name as { firstName?: unknown }).firstName);
    const lastName = text((name as { lastName?: unknown }).lastName);
    return firstName || lastName ? { firstName, lastName } : null;
  } catch {
    return null;
  }
}

export function profileFromOidcClaims(input: {
  providerKey: string;
  claims: Record<string, unknown>;
  /** Apple: the name from the first callback, if this is the callback that had it. */
  appleName?: { firstName: string | null; lastName: string | null } | null;
  /** Microsoft: the access token, only where the installation asked for `User.Read`. */
  graphAccessToken?: string | null;
}): ExternalProfile {
  const profile = emptyProfile();
  if (input.providerKey === "google" || input.providerKey === "microsoft") {
    profile.firstName = text(input.claims.given_name);
    profile.lastName = text(input.claims.family_name);
  }
  if (input.providerKey === "google") {
    profile.pictureUrl = pictureAddress(input.claims.picture);
  }
  if (input.providerKey === "apple" && input.appleName) {
    profile.firstName = input.appleName.firstName;
    profile.lastName = input.appleName.lastName;
  }
  if (input.providerKey === "microsoft") {
    profile.graphAccessToken = input.graphAccessToken?.trim() || null;
  }
  return profile;
}

/** GitHub's `/user`: one `name`, which is the display name and is not split; `avatar_url` the picture. */
export function profileFromGithubUser(user: { name?: unknown; avatar_url?: unknown }): ExternalProfile {
  return {
    ...emptyProfile(),
    displayName: text(user.name),
    pictureUrl: pictureAddress(user.avatar_url),
  };
}

/** Whether an installation's scopes include Graph's `User.Read` (bare or as the full resource URI). */
export function scopesIncludeGraphUserRead(scopes: readonly string[]) {
  return scopes.some((scope) => {
    const normalized = scope.trim().toLowerCase();
    return normalized === "user.read" || normalized.endsWith("/user.read");
  });
}

/** Graph's `/me`: `givenName` and `surname`. */
export function namesFromGraphMe(value: unknown): Pick<ExternalProfile, "firstName" | "lastName"> {
  const me = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return { firstName: text(me.givenName), lastName: text(me.surname) };
}

export type StoredNames = { firstName: string; lastName: string; displayName: string | null };

/**
 * The names a sign-in writes: each field only where the stored one is empty. Null where nothing is to
 * be written, so an account whose fields are filled is not touched.
 */
export function fillEmptyNames(
  stored: StoredNames | null,
  profile: Pick<ExternalProfile, "firstName" | "lastName" | "displayName">,
): StoredNames | null {
  const current: StoredNames = stored ?? { firstName: "", lastName: "", displayName: null };
  const firstName = current.firstName.trim() ? current.firstName : profile.firstName ?? "";
  const lastName = current.lastName.trim() ? current.lastName : profile.lastName ?? "";
  const displayName = current.displayName?.trim() ? current.displayName : profile.displayName ?? current.displayName;
  const changed = firstName !== current.firstName || lastName !== current.lastName ||
    displayName !== current.displayName;
  return changed ? { firstName, lastName, displayName } : null;
}
