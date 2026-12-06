import { describe, expect, it } from "vitest";
import { checkPhisTaxIdFormat, phisTaxIdRegistryFor } from "./tax-id.ts";

/*
 * Each valid id below carries a check digit worked out by hand from its country's published rule; each
 * invalid one differs from a valid one in its last digit or its country.
 */
describe("tax id format checks", () => {
  it("checks a Swiss UID by its modulo 11 digit, with or without the register's suffix", () => {
    expect(checkPhisTaxIdFormat("ch_vat", "CHE-123.456.788 MWST", "CH")).toEqual({ value: "CHE123456788", result: "valid" });
    expect(checkPhisTaxIdFormat("ch_vat", "che123456788", "CH").result).toBe("valid");
    expect(checkPhisTaxIdFormat("ch_vat", "CHE-123.456.789 MWST", "CH").result).toBe("invalid");
    expect(checkPhisTaxIdFormat("ch_vat", "CHE-123.456.788", "DE").result).toBe("invalid");
  });

  it("takes a Swiss UID for a customer in Liechtenstein, one VAT area with Switzerland, and not a five-digit number", () => {
    expect(checkPhisTaxIdFormat("ch_vat", "CHE-123.456.788 MWST", "LI")).toEqual({ value: "CHE123456788", result: "valid" });
    expect(checkPhisTaxIdFormat("ch_vat", "CHE-123.456.789 MWST", "LI").result).toBe("invalid");
    expect(checkPhisTaxIdFormat("ch_vat", "12 345", "LI")).toEqual({ value: "12345", result: "valid" });
    expect(checkPhisTaxIdFormat("ch_vat", "12345 MWST", "LI")).toEqual({ value: "12345", result: "valid" });
    expect(checkPhisTaxIdFormat("ch_vat", "12345", "CH").result).toBe("invalid");
    expect(checkPhisTaxIdFormat("ch_vat", "1234", "LI").result).toBe("invalid");
  });

  it.each([
    ["DE", "DE136695976"], ["DE", "DE 123 456 788"], ["AT", "ATU13585627"], ["BE", "BE0428759497"], ["FR", "FR40303265045"], ["IT", "IT00743110157"],
    ["NL", "NL004495445B01"], ["DK", "DK13585628"], ["FI", "FI20774740"], ["PL", "PL8567346215"], ["PT", "PT501964843"], ["SE", "SE556188840401"],
    ["SI", "SI50223054"], ["LU", "LU26375245"], ["GR", "EL123456789"], ["IE", "IE6388047V"], ["ES", "ESA12345674"],
  ])("takes %s %s", (country, value) => {
    expect(checkPhisTaxIdFormat("eu_vat", value, country).result).toBe("valid");
  });

  it.each([
    ["DE", "DE136695977"], ["AT", "ATU13585628"], ["BE", "BE0428759496"], ["FR", "FR41303265045"], ["IT", "IT00743110158"], ["NL", "NL004495446B01"],
    ["DK", "DK13585629"], ["FI", "FI20774741"], ["PL", "PL8567346216"], ["PT", "PT501964844"], ["SE", "SE556188840501"], ["SI", "SI50223055"],
    ["LU", "LU26375246"], ["FR", "DE136695976"], ["GR", "GR123456789"], ["GB", "GB123456789"], ["DE", "DE12345678"],
  ])("refuses %s %s", (country, value) => {
    expect(checkPhisTaxIdFormat("eu_vat", value, country).result).toBe("invalid");
  });

  it("names no registry in this release, so a registry check answers at the format level", () => {
    expect(phisTaxIdRegistryFor("eu_vat", "DE")).toBeNull();
    expect(phisTaxIdRegistryFor("ch_vat", "CH")).toBeNull();
  });
});
