/**
 * Where a Site's transport key lives (`phis site credential`, `src/db/site-credentials.mts`), shared by the
 * CLI, the unit template and the scaffold. No secret here, only names.
 */

/** The credential name the Site's unit loads the key under; the Site reads `$CREDENTIALS_DIRECTORY/<name>`. */
export const PHIS_SITE_CREDENTIAL_NAME = "phis-site-credential";

/**
 * Where `phis init` writes a new Site's key, relative to the Site's source root: the file the unit loads
 * (`LoadCredential=phis-site-credential:<root>/config/phis-site-credential`), and the one the operator's CLI
 * on the Site host reads for its own calls on the Site's behalf (`phis update`, `phis site check`). The
 * Site runtime itself never reads it there.
 */
export const PHIS_SITE_CREDENTIAL_FILE = `config/${PHIS_SITE_CREDENTIAL_NAME}`;
