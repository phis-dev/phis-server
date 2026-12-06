/**
 * Where a host keeps what its stages share, beside its stages: Local media, the Sites' sources and the
 * links to their running releases. One host, one layout -- every stage names the same three unless its
 * configuration says otherwise, which is why `phis stage remove` lists them and never removes them.
 * `phis install` creates them (`src/lib/configured-directories.ts`). A module of their own, with no imports,
 * so code that reaches the browser -- the operator's deployment snippets -- names the same paths.
 *
 * On Linux everything is under `/srv/phis`, as the Debian package lays it out. On Windows it is under
 * `%ProgramData%\phis`, the machine-wide data directory, with the program itself under `%ProgramFiles%`;
 * the service wrapper's log files and npm's cache, which have a home of their own on Linux (the journal,
 * `/var/cache/phis-npm`), sit there too. The platform is read from the process where there is one; in the
 * browser there is none, and the Linux names stand -- the browser is handed the configured roots anyway.
 */
export type PhisHostLayout = {
  dataRoot: string;
  stagesRoot: string;
  mediaRoot: string;
  siteSourceRoot: string;
  siteInstanceRoot: string;
  /** Where service wrappers write the processes' output; null where the journal keeps it. */
  logRoot: string | null;
  /** npm's cache for the service account (`src/lib/site-versions.mts`). */
  npmCacheRoot: string;
};

type PhisHostProcess = { platform?: string; env?: Record<string, string | undefined> };

export function resolvePhisHostLayout(
  platform = readHostProcess()?.platform,
  env = readHostProcess()?.env ?? {},
): PhisHostLayout {
  if (platform === "win32") {
    const root = `${(env.ProgramData?.trim() || "C:\\ProgramData").replace(/[\\/]+$/u, "")}\\phis`;
    return {
      dataRoot: root,
      stagesRoot: `${root}\\stages`,
      mediaRoot: `${root}\\media`,
      siteSourceRoot: `${root}\\sites`,
      siteInstanceRoot: `${root}\\instances`,
      logRoot: `${root}\\logs`,
      npmCacheRoot: `${root}\\npm-cache`,
    };
  }
  return {
    dataRoot: "/srv/phis",
    stagesRoot: "/srv/phis/stages",
    mediaRoot: "/srv/phis/media",
    siteSourceRoot: "/srv/phis/sites",
    siteInstanceRoot: "/srv/phis/instances",
    logRoot: null,
    npmCacheRoot: "/var/cache/phis-npm",
  };
}

function readHostProcess(): PhisHostProcess | undefined {
  return (globalThis as { process?: PhisHostProcess }).process;
}

const PHIS_HOST_LAYOUT = resolvePhisHostLayout();

export const PHIS_DEFAULT_STAGES_ROOT = PHIS_HOST_LAYOUT.stagesRoot;
export const PHIS_DEFAULT_MEDIA_ROOT = PHIS_HOST_LAYOUT.mediaRoot;
export const PHIS_DEFAULT_SITE_SOURCE_ROOT = PHIS_HOST_LAYOUT.siteSourceRoot;
export const PHIS_DEFAULT_SITE_INSTANCE_ROOT = PHIS_HOST_LAYOUT.siteInstanceRoot;
export const PHIS_DEFAULT_LOG_ROOT = PHIS_HOST_LAYOUT.logRoot;
export const PHIS_DEFAULT_NPM_CACHE_ROOT = PHIS_HOST_LAYOUT.npmCacheRoot;
