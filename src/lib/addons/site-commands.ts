import "server-only";

import { NextResponse } from "next/server";

import type { PhisSiteAddonCommandListAnswer } from "@phis/contracts/addon";

import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { decidePhisAreaAdmission, phisOwnLadderOf, readPhisActingSubject } from "@/lib/addons/levels-capability";
import { verifyPhisAddonRegistryState } from "@/lib/addons/registry-state";

/*
 * What `/api/site/addons/{scope}/{name}/commands` shares: the Add-on the path names, and its commands as one
 * member sees them (SERVER_ADDONS.md, Commands).
 */

export function readPhisAddonPathId(scope: string, name: string) {
  return `${decodeURIComponent(scope)}/${decodeURIComponent(name)}`;
}

export function answerPhisAddonNotFound() {
  return NextResponse.json({ error: "Add-on not found." }, { status: 404 });
}

/**
 * The Add-on's commands a member can be asked about, each with whether this one may run it; a command that
 * states no `requires` is the operator's and left out. Null where the Site has no such Add-on.
 */
export async function listPhisSiteAddonCommands(siteId: number, addonId: string, userId: number): Promise<PhisSiteAddonCommandListAnswer | null> {
  const entry = getPhisAddonInstalledManifest()[addonId];
  if (!entry || await verifyPhisAddonRegistryState(entry, siteId) === "hidden") return null;
  const subject = await readPhisActingSubject(siteId, userId, phisOwnLadderOf(entry.manifest));
  return {
    commands: (entry.manifest.commands ?? []).filter((command) => command.requires?.length).map(({ id, description, input, area, requires }) => ({
      id,
      description,
      ...(input === undefined ? {} : { input }),
      area,
      permitted: decidePhisAreaAdmission(subject, area, requires).admitted,
    })),
  };
}
