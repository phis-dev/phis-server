import {
  buildPhiSiteReleaseArtifact,
  runPhiSitePackageCommand,
  type PhiSiteScaffoldPackageManager,
} from "../lib/site-scaffold.mts";
import { describeModuleMediaOutcome, syncModuleMediaWithWarnings } from "./module-media.mts";
import { describeModuleProductOutcome, syncModuleProducts } from "./module-products.mts";

/** Called after installation: media failures defer dependent proposals and still allow the build. */
export async function runSiteUpdateAfterInstall(input: {
  siteKey: string;
  siteRoot: string;
  packageNames: readonly string[];
  manager: PhiSiteScaffoldPackageManager;
  as?: string;
  operatorToken?: string;
  /** The Site's Server Actions key, for the build only (src/cli/site-instances.mts). */
  serverActionsKey: string;
  json: boolean;
}) {
  const moduleMedia = await syncModuleMediaWithWarnings(input);
  if (!input.json && moduleMedia) {
    for (const item of moduleMedia.items.filter((entry) => entry.status !== "unchanged")) {
      console.log(`  module media: ${describeModuleMediaOutcome(item)}`);
    }
  }
  // Product proposals may name missing pictures; do not mutate them after an incomplete media import.
  const mediaFailed = moduleMedia === null || moduleMedia.refused.length > 0;
  const moduleProducts = mediaFailed ? null : await syncModuleProducts(input);
  if (mediaFailed) {
    const sourceArg = `'${input.siteRoot.replace(/'/g, "'\\''")}'`;
    const actorArg = input.as ? ` --as '${input.as.replace(/'/g, "'\\''")}'` : "";
    console.warn(`Warning: Module product proposals deferred because Module media sync did not finish successfully. After fixing media, run phis module products sync --site ${input.siteKey} --path ${sourceArg}${actorArg}. Continuing with the Site build.`);
  }
  if (!input.json && moduleProducts) {
    for (const item of moduleProducts.items.filter((entry) => entry.status !== "taken")) {
      console.log(`  module products: ${describeModuleProductOutcome(item)}`);
    }
  }
  await runPhiSitePackageCommand(input.siteRoot, input.manager, ["run", "typecheck"]);
  await runPhiSitePackageCommand(input.siteRoot, input.manager, ["run", "build"], {
    NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: input.serverActionsKey,
  });
  const release = await buildPhiSiteReleaseArtifact(input.siteRoot);
  return { moduleMedia, moduleProducts, release };
}
