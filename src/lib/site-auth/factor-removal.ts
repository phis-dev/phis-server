export type FactorRemovalRefusal = "last_required_factor" | "last_sign_in_method";

export type RemovableFactor = {
  id: string;
  /** The two kinds a person removes themselves (`DELETE account/factors/:id`); recovery codes are not removed one by one. */
  kind: "totp" | "passkey";
  confirmed: boolean;
  /** Whether the factor can still be used here: a confirmed TOTP, or a passkey of the Site's current host. */
  usable: boolean;
};

/**
 * Whether a person may remove one of their own factors, so that nobody locks themselves out.
 *
 * - An unconfirmed factor (a TOTP enrollment never finished) protects nothing and always goes.
 * - Where the Site's policy asks this person for a second factor, the last usable second factor -- an
 *   authenticator app or a passkey -- stays.
 * - A passkey is a way in on its own. The last usable one stays unless the person has another: a
 *   password the Site accepts, or a linked provider identity the Site offers sign-in with
 *   (`otherSignInMethod`).
 *
 * Answers `null` where the removal may go ahead, else why not.
 */
export function decideFactorRemoval(input: {
  factor: RemovableFactor;
  factors: readonly RemovableFactor[];
  secondFactorRequired: boolean;
  otherSignInMethod: boolean;
}): FactorRemovalRefusal | null {
  const { factor } = input;
  if (!factor.confirmed) {
    return null;
  }
  const remaining = input.factors.filter((entry) => entry.id !== factor.id && entry.confirmed && entry.usable);
  if (input.secondFactorRequired && remaining.length === 0) {
    return "last_required_factor";
  }
  if (
    factor.kind === "passkey" &&
    factor.usable &&
    !input.otherSignInMethod &&
    !remaining.some((entry) => entry.kind === "passkey")
  ) {
    return "last_sign_in_method";
  }
  return null;
}
