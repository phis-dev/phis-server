/**
 * Whether a release the Site runs holds the Add-on's Module half, as its hosts reported it
 * (`phis site builds list`). Asked for `phis addon site --enable`, which refuses without it, and for
 * `--disable`, which says that the Module half deactivates and can be removed.
 */
export async function isPhisAddonModuleHalfRunning(input: {
  declaredModules: readonly unknown[];
  modulePackage: string | null;
  readRunning: () => Promise<ReadonlyArray<{ name: string }> | null>;
}) {
  if (input.declaredModules.length === 0) return false;
  const running = await input.readRunning();
  return running?.some((entry) => entry.name === input.modulePackage) === true;
}
