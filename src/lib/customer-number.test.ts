import { describe, expect, it } from "vitest";

import { formatCustomerNumber, parseCustomerNumber } from "./customer-number.ts";

describe("customer numbers", () => {
  it("are the Site's prefix in capitals and the account id to seven digits, none without a prefix", () => {
    expect(formatCustomerNumber(" phi ", 1234)).toBe("PHI-0001234");
    expect(formatCustomerNumber("PHI", 123456789)).toBe("PHI-123456789");
    expect(formatCustomerNumber(null, 12)).toBeNull();
    expect(formatCustomerNumber("  ", 12)).toBeNull();
  });

  it("are read back to the account in any case, the hyphen optional, and only with the Site's own prefix", () => {
    for (const typed of ["PHI-0001234", "phi-0001234", " Phi1234 ", "PHI-1234"]) expect(parseCustomerNumber("phi", typed)).toBe(1234);
    expect(parseCustomerNumber("PHI", formatCustomerNumber("PHI", 42)!)).toBe(42);
    for (const typed of ["XYZ-0001234", "PHI-", "PHI-0000000", "PHI--12", "PHI-12a", "PHI 12", "PHI-99999999999", "PHI-2147483648", "Philipp", "1234"]) {
      expect(parseCustomerNumber("PHI", typed)).toBeNull();
    }
    expect(parseCustomerNumber(null, "PHI-0001234")).toBeNull();
  });
});
