/* A Site's host names, for the Server's setup, its database layer and the CLI alike. */

export function normalizeHostname(value: string) {
  return value.trim().toLowerCase();
}

/** The host a Site's mail names itself by: its hostname, else that of its public address. */
export function buildMailHost(hostname: string, publicBaseUrl: string) {
  const normalizedHostname = normalizeHostname(hostname);
  if (normalizedHostname) {
    return normalizedHostname;
  }

  try {
    return new URL(publicBaseUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}
