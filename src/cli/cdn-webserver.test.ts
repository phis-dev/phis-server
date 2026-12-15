import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { phisCdnSignedPayload } from "@phis/contracts/addon";

import { buildPhisCdnSignedUrl, newPhisCdnMintNonce, newPhisCdnSigningSecret, phisCdnSignedUri, signPhisCdnAddress } from "../lib/cdn-core.ts";
import { renderPhisApiApacheConfig, renderPhisApiNginxConfig } from "./api-host.mts";
import {
  PHIS_CDN_CADDY_PRIVATE_REFUSAL,
  readPhisCdnWebServerFormat,
  renderPhisCdnApacheConfig,
  renderPhisCdnApacheLua,
  renderPhisCdnCaddyConfig,
  renderPhisCdnNginxConfig,
  renderPhisCdnNginxSecretFile,
  renderPhisCdnSecretFile,
  renderPhisCdnWebServer,
  type PhisCdnHostInput,
} from "./cdn-webserver.mts";

/*
 * The signature of a minted address and the files of the CDN host that check it. The vector below was
 * computed apart from this code (Python: urlsafe_b64encode(md5(payload)).rstrip("=")), as nginx's
 * secure_link_md5 computes it; Apache's Lua takes the hex digest to bytes and base64 to base64url, which
 * the second recomputation follows step by step.
 */

const SECRET = "0123456789abcdef".repeat(4);
const KEY = "app/1:2.0+beta~rc.1/App_1.dmg";

const gated = (rest: Partial<PhisCdnHostInput> = {}): PhisCdnHostInput => ({
  host: "cdn.example.com",
  upstream: "http://127.0.0.1:3902",
  tls: true,
  private: { bucketHost: "private.cdn.example.com", secretFile: "/etc/nginx/phis-cdn/cdn.example.com.secret.conf" },
  ...rest,
});

describe("a minted address", () => {
  it("signs base64url(md5(\"<e>|<uri>|<n> <secret>\")) over the decoded path, as nginx secure_link does", () => {
    const uri = phisCdnSignedUri(KEY);
    expect(uri).toBe("/.p/app/1:2.0+beta~rc.1/App_1.dmg");
    const signature = signPhisCdnAddress({ expires: 1767225600, uri, nonce: "AbCdEfGh12345678", secret: SECRET });
    expect(signature).toBe("Bb-RTZYSBgXIuy2zToUiRA");

    // Apache's way: the hex digest to bytes, base64, then the URL-safe alphabet without padding.
    const hex = createHash("md5").update(phisCdnSignedPayload(1767225600, uri, "AbCdEfGh12345678", SECRET)).digest("hex");
    const viaHex = Buffer.from(hex, "hex").toString("base64").replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
    expect(viaHex).toBe(signature);
  });

  it("encodes each segment in the address while the signature covers the decoded one", () => {
    const url = buildPhisCdnSignedUrl("https://cdn.example.com", KEY, { expires: 1767225600, nonce: "AbCdEfGh12345678", signature: "Bb-RTZYSBgXIuy2zToUiRA" });
    expect(url).toBe("https://cdn.example.com/.p/app/1%3A2.0%2Bbeta~rc.1/App_1.dmg?e=1767225600&n=AbCdEfGh12345678&s=Bb-RTZYSBgXIuy2zToUiRA");
    expect(decodeURIComponent(new URL(url).pathname)).toBe(phisCdnSignedUri(KEY));
  });

  it("parts expiry, path and nonce, and the CDN host still holds the nonce to its minted length", () => {
    // The address of x.zip.sig no longer carries the signature of x.zip with the nonce ".sig<nonce>".
    const nonce = "AbCdEfGh12345678";
    const signed = signPhisCdnAddress({ expires: 1767225600, uri: phisCdnSignedUri("app/1/x.zip.sig"), nonce, secret: SECRET });
    expect(signPhisCdnAddress({ expires: 1767225600, uri: phisCdnSignedUri("app/1/x.zip"), nonce: `.sig${nonce}`, secret: SECRET })).not.toBe(signed);
    // Nor does a shorter expiry lend its digits to the path's front: the separator stands between them.
    expect(phisCdnSignedPayload(17672256, "00/.p/app/1/x.zip", nonce, SECRET)).not.toBe(phisCdnSignedPayload(1767225600, "/.p/app/1/x.zip", nonce, SECRET));
    // Both files refuse a nonce Core did not mint before they look at the signature; a minted one passes.
    const nginx = renderPhisCdnNginxConfig(gated());
    const rule = /if \(\$arg_n !~ "([^"]+)"\) \{ return 403; \}/u.exec(nginx);
    expect(rule?.[1]).toBe("^[A-Za-z0-9_-]{16}$");
    const pattern = new RegExp(rule![1]!, "u");
    expect(pattern.test(`.sig${nonce}`)).toBe(false);
    expect(pattern.test(nonce.slice(1))).toBe(false);
    expect(pattern.test(newPhisCdnMintNonce())).toBe(true);
    expect(nginx.indexOf("if ($arg_n !~")).toBeLessThan(nginx.indexOf("if ($secure_link = \"\")"));
    const lua = renderPhisCdnApacheLua({ host: "cdn.example.com", secretFile: "/etc/apache2/phis-cdn/cdn.example.com.secret" });
    expect(lua).toContain("if #n ~= 16 or not n:match(\"^[A-Za-z0-9_%-]+$\") then\n    return 403");
    expect(lua.indexOf("if #n ~= 16")).toBeLessThan(lua.indexOf("local hex = r:md5"));
  });

  it("draws a nonce of 16 base64url characters and a secret of 64 hex digits", () => {
    expect(newPhisCdnMintNonce()).toMatch(/^[A-Za-z0-9_-]{16}$/u);
    expect(newPhisCdnSigningSecret()).toMatch(/^[0-9a-f]{64}$/u);
    expect(newPhisCdnMintNonce()).not.toBe(newPhisCdnMintNonce());
  });
});

describe("the CDN host's files", () => {
  it("reads the format, nginx unless stated", () => {
    expect(readPhisCdnWebServerFormat(undefined)).toBe("nginx");
    expect(readPhisCdnWebServerFormat("apache2")).toBe("apache");
    expect(() => readPhisCdnWebServerFormat("iis")).toThrow(/nginx, apache, caddy/u);
  });

  it("nginx: checks /.p/ with secure_link before the private bucket, logs the nonce and never prints the secret", () => {
    const file = renderPhisCdnNginxConfig(gated());
    expect(file).toContain("include /etc/nginx/phis-cdn/cdn.example.com.secret.conf;");
    expect(file).toContain("location ^~ /.p/ {");
    expect(file).toContain("secure_link $arg_s,$arg_e;");
    expect(file).toContain("secure_link_md5 \"$arg_e|$uri|$arg_n $phis_cdn_secret_cdn_example_com\";");
    expect(file).toContain("if ($secure_link = \"\") { return 403; }");
    expect(file).toContain("if ($secure_link = \"0\") { return 410; }");
    expect(file).toContain("proxy_set_header Host private.cdn.example.com;");
    // The public side asks for the public bucket by the CDN's own host: a visitor's Host never picks the
    // private bucket (H1). No $host anywhere in the file, the redirect included.
    expect(file).toContain("proxy_set_header Host cdn.example.com;");
    expect(file).not.toContain("$host");
    expect(renderPhisCdnNginxConfig(gated({ tls: false }))).not.toContain("$host");
    expect(file).toContain("proxy_pass http://127.0.0.1:3902/;");
    expect(file).toContain("add_header Cache-Control \"private, no-store\" always;");
    expect(file).toContain("set $phis_cdn_nonce_cdn_example_com $arg_n;");
    expect(file).toContain("n=$phis_cdn_nonce_cdn_example_com");
    // The signature reaches neither the log nor the storage.
    expect(file).toContain("set $args \"\";");
    expect(file).not.toContain("$request ");
    // Served on HTTPS only once TLS is on: the private block sits in the 443 server, not beside the redirect.
    expect(file.indexOf("location ^~ /.p/")).toBeGreaterThan(file.indexOf("listen 443 ssl;"));
    expect(file).toMatchSnapshot();

    const secret = renderPhisCdnNginxSecretFile("cdn.example.com", SECRET);
    expect(secret).toContain(`map $host $phis_cdn_secret_cdn_example_com {\n    default "${SECRET}";\n}`);
    expect(() => renderPhisCdnNginxSecretFile("cdn.example.com", "not hex\"; evil")).toThrow(/64 lowercase hex/u);
  });

  it("nginx: a CDN without a private bucket has no /.p/ and no secret", () => {
    const file = renderPhisCdnNginxConfig(gated({ private: null, tls: false }));
    expect(file).not.toContain("/.p/");
    expect(file).not.toContain("include ");
    expect(file).not.toContain("secure_link");
  });

  it("apache: the same vhost, the Lua check on /.p/ and the Lua beside it", () => {
    const input = gated({
      private: { bucketHost: "private.cdn.example.com", secretFile: "/etc/apache2/phis-cdn/cdn.example.com.secret", luaFile: "/etc/apache2/phis-cdn/cdn.example.com.lua" },
    });
    const rendered = renderPhisCdnWebServer("apache", input);
    expect(rendered.content).toContain("# Modules: a2enmod proxy proxy_http headers lua ssl");
    expect(rendered.content).toContain("ProxyPass /.p/ http://127.0.0.1:3902/");
    expect(rendered.content.indexOf("ProxyPass /.p/")).toBeLessThan(rendered.content.indexOf("ProxyPass / http"));
    expect(rendered.content).toContain("LuaHookAccessChecker /etc/apache2/phis-cdn/cdn.example.com.lua phis_cdn_check early");
    expect(rendered.content).toContain("RequestHeader set Host \"private.cdn.example.com\"");
    // The public Location names the public bucket, and the private one, merged after it, overrides it (H1).
    // ProxyPreserveHost stays On: Off would send the upstream's address and ignore RequestHeader.
    expect(rendered.content).toContain("ProxyPreserveHost On");
    expect(rendered.content.indexOf("RequestHeader set Host \"cdn.example.com\"")).toBeGreaterThan(0);
    expect(rendered.content.indexOf("RequestHeader set Host \"cdn.example.com\""))
      .toBeLessThan(rendered.content.indexOf("RequestHeader set Host \"private.cdn.example.com\""));
    expect(renderPhisCdnApacheConfig(gated({ private: null, tls: false }))).toContain("RequestHeader set Host \"cdn.example.com\"");
    expect(rendered.content).toContain("<LimitExcept GET>");
    expect(rendered.content).toContain("\"expr=%{REQUEST_STATUS} in {'200', '206', '304'}\"");
    expect(rendered.content).toMatchSnapshot();
    expect(rendered.companions).toEqual([{ path: "/etc/apache2/phis-cdn/cdn.example.com.lua", content: renderPhisCdnApacheLua({
      host: "cdn.example.com", secretFile: "/etc/apache2/phis-cdn/cdn.example.com.secret",
    }) }]);
    const lua = rendered.companions[0]!.content;
    expect(lua).toContain("local hex = r:md5(e .. \"|\" .. r.uri .. \"|\" .. n .. \" \" .. secret)");
    expect(lua).toContain("if signature ~= s then\n    return 403");
    expect(lua).toContain("if tonumber(e) < os.time() then\n    return 410");
    expect(lua).not.toContain(SECRET);
    expect(lua).toMatchSnapshot();
    expect(renderPhisCdnSecretFile("apache", "cdn.example.com", SECRET)).toBe(`${SECRET}\n`);
  });

  it("apache: without a private bucket no Lua and no lua module", () => {
    const rendered = renderPhisCdnWebServer("apache", gated({ private: null, tls: false }));
    expect(rendered.companions).toEqual([]);
    expect(rendered.content).toContain("# Modules: a2enmod proxy proxy_http headers\n");
    expect(rendered.content).not.toContain("/.p/");
  });

  it("caddy: the public bucket only, and a private one refused with the way out", () => {
    const file = renderPhisCdnCaddyConfig(gated({ private: null }));
    expect(file).toContain("cdn.example.com {");
    expect(file).toContain("reverse_proxy 127.0.0.1:3902 {");
    expect(file).toContain("@stored status 200 206 304");
    expect(file).toContain("header_up Host cdn.example.com");
    expect(file).not.toContain("{host}");
    expect(file).toMatchSnapshot();
    expect(() => renderPhisCdnCaddyConfig(gated())).toThrow(PHIS_CDN_CADDY_PRIVATE_REFUSAL);
    expect(() => renderPhisCdnSecretFile("caddy", "cdn.example.com", SECRET)).toThrow(/--format nginx/u);
  });
});

describe("the API host's Apache file", () => {
  const input = { site: "acme", host: "api.example.com", upstream: "http://127.0.0.1:3000", core: "http://127.0.0.1:5301", tls: true };

  it("passes the same doors as the nginx file, strips the same headers and answers 404 for the rest", () => {
    const apache = renderPhisApiApacheConfig(input);
    const nginx = renderPhisApiNginxConfig(input);
    expect(nginx).toContain("location /api/hooks/");
    expect(apache).toContain("ProxyPass /api/hooks/ http://127.0.0.1:3000/api/hooks/ connectiontimeout=5 timeout=60");
    expect(apache).toContain("ProxyPass /api/addons/ http://127.0.0.1:3000/api/addons/ connectiontimeout=5 timeout=60");
    expect(apache).toContain("ProxyPassMatch \"^/api/v1/tr$\" http://127.0.0.1:5301/api/v1/tr connectiontimeout=5 timeout=3600");
    expect(apache).toContain("ProxyPassMatch \"^/api/v1/locales$\" http://127.0.0.1:5301/api/v1/locales connectiontimeout=5 timeout=3600");
    expect(apache).toContain("RedirectMatch 404 \"^/(?!api/hooks/|api/addons/|api/v1/tr$|api/v1/locales$|\\.well-known/acme-challenge/)\"");
    const mirror = apache.slice(apache.indexOf("<LocationMatch \"^/api/v1/(tr|locales)$\">"));
    expect(mirror.slice(0, mirror.indexOf("</LocationMatch>"))).not.toContain("x-phis-token");
    expect(apache).toContain("    RequestHeader unset x-phis-token");
    expect(apache).toContain("LimitRequestBody 1048576");
    expect(apache).toMatchSnapshot();
  });
});
