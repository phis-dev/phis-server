import type { PhisEntitlementErrorCode } from "@phis/contracts/addon";

/**
 * Every refusal of `entitlements:v1` (`PhisEntitlementError` of the contract): the `name` and the `code`
 * are what an Add-on reads (`isPhisEntitlementError`), the message is for a log. Not `server-only`: the
 * database layer throws it too, and the CLI loads that.
 */
export class PhisEntitlementError extends Error {
  override readonly name = "PhisEntitlementError" as const;
  readonly code: PhisEntitlementErrorCode;

  constructor(code: PhisEntitlementErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
