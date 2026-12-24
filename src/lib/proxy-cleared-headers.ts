/*
 * Headers a public web server sets empty before passing a request on, because a caller outside must not be
 * able to say them: a member's token (a Site's process adds it for a direct local caller), the address the
 * transport host saw and the key a hook is relayed with (`@phis/contracts/http`). Pure strings, rendered
 * into the configurations the CLI and the operator panel write.
 */

import {
  PHIS_MEMBER_TOKEN_HEADER,
  PHIS_RELAY_TOKEN_HEADER,
  PHIS_TRANSPORT_ADDRESS_HEADER,
} from "@phis/contracts/http";

/**
 * Set to `1` by every web server configuration that forwards a public name to Core itself: a Site key is
 * refused beside it. A caller that writes it only loses what it could do. Core's own, no part of a client's
 * contract.
 */
export const PHIS_PUBLIC_PROXY_HEADER = "x-phis-public-proxy";

/** Written by the transport listener alone, with a secret of its process (`transport-door.ts`). */
export const PHIS_TRANSPORT_DOOR_HEADER = "x-phis-transport-door";

export const PHIS_PROXY_CLEARED_HEADERS = [
  PHIS_MEMBER_TOKEN_HEADER,
  PHIS_TRANSPORT_ADDRESS_HEADER,
  PHIS_RELAY_TOKEN_HEADER,
] as const;

/** A Site's web server also clears the Site key: only the Site's own process presents it. */
export const PHIS_SITE_PROXY_CLEARED_HEADERS = [...PHIS_PROXY_CLEARED_HEADERS, "x-phis-token"] as const;
