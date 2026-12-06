import type { PhisProductErrorCode } from "@phis/contracts/addon";

/**
 * Every refusal of `products:v1` (`PhisProductError` of the contract): the `name` and the `code` are what
 * an Add-on reads (`isPhisProductError`), the message is for a log or the operator. The directory's rules
 * (`PhisProductRuleError`) and a draft's (`PhisProductDraftError`) are kinds of it, so the Site's own
 * routes keep telling them apart. Not `server-only`: the database layer and the CLI throw it too.
 */
export class PhisProductError extends Error {
  override readonly name = "PhisProductError" as const;
  readonly code: PhisProductErrorCode;

  constructor(code: PhisProductErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
