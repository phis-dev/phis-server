import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type PhiSiteModuleEntry = {
  packageName: string;
  origin: "local" | "resolved" | "source";
  spec?: string;
};

export type PhiSiteModuleDesiredState = {
  formatVersion: 1;
  sites: Record<string, { modules: PhiSiteModuleEntry[] }>;
};

/** The operator-owned desired state shared by CLI writers and uncached Core deletion guards. */
export function siteModuleDesiredStatePath(root: string) {
  return path.join(/* turbopackIgnore: true */ root, "config", "phis-modules.json");
}

/**
 * Absence is an empty state, not an error.
 *
 * An installation that never added a Module has no file, and refusing to read one would make every
 * `module list` on a fresh machine look like a fault.
 */
export function readSiteModuleDesiredState(root: string): PhiSiteModuleDesiredState {
  const file = siteModuleDesiredStatePath(root);
  if (!existsSync(file)) {
    return { formatVersion: 1, sites: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Could not parse ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const state = parsed as Partial<PhiSiteModuleDesiredState>;
  if (state?.formatVersion !== 1 || typeof state.sites !== "object" || state.sites === null) {
    throw new Error(`Invalid Site Module desired state in ${file}.`);
  }
  for (const [siteKey, site] of Object.entries(state.sites)) {
    if (!Array.isArray(site?.modules)) {
      throw new Error(`Invalid Site Module desired state for site "${siteKey}" in ${file}.`);
    }
  }
  return state as PhiSiteModuleDesiredState;
}
