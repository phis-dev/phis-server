/*
 * The other stages of this host, as far as Core can know them: their environment files. A transport port that
 * is another stage's own port would take that stage's traffic, or lose to it. Shared with the CLI.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { PHIS_DEFAULT_STAGES_ROOT } from "./host-layout.ts";

/** The package's port where a stage's `.env` names none (`phis proxy` reads it the same way). */
const STAGE_DEFAULT_PORT = 5301;

/**
 * The name of another stage that serves on `port`, or null. A stage whose `.env` cannot be read is not known
 * here. Further instances of one stage record their ports nowhere Core can read.
 */
export function findPhiSiblingStageOnPort(port: number, ownRoot: string | null, stagesRoot = PHIS_DEFAULT_STAGES_ROOT) {
  if (!existsSync(stagesRoot)) return null;
  const own = ownRoot ? path.resolve(ownRoot) : null;
  for (const entry of readdirSync(stagesRoot, { withFileTypes: true })) {
    const root = path.resolve(stagesRoot, entry.name);
    if (!entry.isDirectory() || root === own) continue;
    let env: string;
    try {
      env = readFileSync(path.join(root, ".env"), "utf8");
    } catch {
      continue;
    }
    if (Number(/^PORT=(\d+)\s*$/mu.exec(env)?.[1] ?? STAGE_DEFAULT_PORT) === port) return entry.name;
  }
  return null;
}
