/**
 * Where a Site's transport key lives (`phis site credential`, `src/db/site-credentials.mts`), shared by the
 * CLI and the unit template. No secret here, only names.
 */

/** The credential name the Site's unit loads the key under; the Site reads `$CREDENTIALS_DIRECTORY/<name>`. */
export const PHIS_SITE_CREDENTIAL_NAME = "phis-site-credential";

/**
 * Where a Site keeps its key, relative to the Site's source root (`phis-site credential generate`): the file
 * the unit loads (`LoadCredential=phis-site-credential:<root>/config/phis-site-credential`), and the one
 * `phis-site` on the Site host reads for its own calls on the Site's behalf. The Site runtime itself never
 * reads it there.
 */
export const PHIS_SITE_CREDENTIAL_FILE = `config/${PHIS_SITE_CREDENTIAL_NAME}`;
