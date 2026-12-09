/**
 * Where a Site's passkeys belong: the relying-party id is the host the Site answers on, and the origin
 * a ceremony must come from is the Site's public origin.
 *
 * Both are read from the Site's public URL at the moment they are needed, never stored per Site. A
 * passkey stores the RP id it was registered for; when the Site moves to another host the two no longer
 * match and the passkey stops working, which is what WebAuthn would do in the browser anyway.
 */
export function resolvePasskeyRelyingParty(publicBaseUrl: string) {
  const url = new URL(publicBaseUrl);
  return { rpId: url.hostname.toLowerCase(), origin: url.origin };
}

export type PasskeyRelyingParty = ReturnType<typeof resolvePasskeyRelyingParty>;
