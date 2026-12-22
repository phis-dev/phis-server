export const PHIS_ADDON_FLAG_GLOBALLY_ENABLED = 1 << 0;

export const PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED = 1 << 0;

export const PHIS_INSTANCE_FLAG_READY = 1 << 0;

/**
 * `phis instance drain` ran for the instance while it was up: it stays out of rotation -- its heartbeat
 * keeps the bit and no longer sets Ready, and `GET /api/v1/ready` answers 503 -- until the process starts
 * again under the id, whose first heartbeat clears it.
 */
export const PHIS_INSTANCE_FLAG_DRAINED = 1 << 1;

/**
 * The longest key an Add-on may give `notify` or `emit` to say a thing once (SERVER_ADDONS.md). One
 * number for both, because both write the same promise into their outboxes.
 */
export const PHIS_ADDON_DEDUPE_KEY_MAX_LENGTH = 200;

/** The SQL test that a `site_server_addons` row is ready on its Site: asked for and configured. */
export const phisAddonReadyOnSiteSql = (row: string) =>
  `(${row}.flags & ${PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED}) <> 0 AND ${row}.configuration_status = 'ready'`;
