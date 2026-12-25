import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildApacheConfig,
  buildCaddyConfig,
  buildNginxConfig,
  buildPolkitRule,
  buildSiteHostFile,
  buildSystemdBuildUnit,
  buildSystemdSlice,
  buildSystemdUnit,
  PHIS_SITE_DEFAULT_USER,
  resolveSiteBuildUnitName,
  resolveSiteCliPath,
  resolveSiteLimits,
  resolveSiteLocalInstanceCount,
  resolveSiteLocalInstancePaths,
  resolveSiteLocalInstances,
  resolveSiteRuntimeDirectoryName,
  resolveSiteServiceAccount,
  resolveSiteSliceName,
  resolveSiteSourcePath,
  resolveSiteStaticPool,
  resolveSiteUnitInaccessiblePaths,
  type SiteDeploymentRecord,
} from "./site-deployment-config.ts";

const site: SiteDeploymentRecord = { id: 7, key: "acme-shop", name: "ACME", hostname: "www.acme.test" };
const settings = {
  basePort: 52000,
  overrides: {
    "acme-shop": {
      instances: [
        { host: "localhost", port: 52007, path: "/srv/phis/instances/acme-shop" },
        { host: "10.0.0.2", port: 52017, path: "/srv/phis/instances/acme-shop-2" },
      ],
    },
  },
};

/** A unit that hides nothing: what these tests look at is elsewhere. */
const hidden = { inaccessiblePaths: [] as string[] };

/** `base` with `count` instances of the Site on this host. */
function numbered<T extends { basePort?: number; overrides?: Record<string, object> }>(base: T, key: string, count: number) {
  return { ...base, overrides: { ...base.overrides, [key]: { ...base.overrides?.[key], localInstances: count } } };
}

describe("the generated nginx configuration", () => {
  /*
   * The phis-host README's finding: with a pooled upstream, nginx must give idle connections up before
   * Node does, or a POST lands on a closed one and fails with 502.
   */
  it("pools every instance with a keep-alive below Node's", () => {
    const config = buildNginxConfig(site, settings);

    expect(config).toContain("upstream phis_site_acme_shop {");
    expect(config).toContain("  server 127.0.0.1:52007 max_fails=1 fail_timeout=10s;");
    expect(config).toContain("  server 10.0.0.2:52017 max_fails=1 fail_timeout=10s;");
    expect(config).toMatch(/keepalive \d+;/);
    expect(config).toContain("keepalive_timeout 4s;");
    expect(config).toContain("proxy_pass http://phis_site_acme_shop;");
    expect(config).toContain("proxy_http_version 1.1;");
  });

  it("upgrades a connection only when asked, and passes the host with its port", () => {
    const config = buildNginxConfig(site, settings);

    expect(config).toMatch(/map \$http_upgrade \$phis_site_acme_shop_connection \{\n {2}default upgrade;\n {2}"" {6}"";\n\}/);
    expect(config).toContain("proxy_set_header Connection $phis_site_acme_shop_connection;");
    expect(config).not.toContain('Connection "upgrade"');
    expect(config).toContain("proxy_set_header Host $http_host;");
    expect(config).toContain("proxy_set_header X-Forwarded-Host $http_host;");
    // The map and the pool belong to the http context, ahead of the server block that uses them.
    expect(config.indexOf("map ")).toBeLessThan(config.indexOf("server {"));
    expect(config.indexOf("upstream ")).toBeLessThan(config.indexOf("server {"));
  });
});

describe("the generated systemd unit", () => {
  it("is written for one instance at a time and says how to bound the render cache", () => {
    const first = buildSystemdUnit(site, settings, hidden);
    const second = buildSystemdUnit(site, settings, { ...hidden, instanceIndex: 1 });

    expect(first).toContain("WorkingDirectory=/srv/phis/instances/acme-shop\n");
    expect(first).toContain("Environment=PORT=52007");
    expect(second).toContain("WorkingDirectory=/srv/phis/instances/acme-shop-2\n");
    expect(second).toContain("Environment=PORT=52017");
    expect(first).toContain("#Environment=PHIS_RENDER_CACHE_MB=128");
    // A Site reports no readiness to drain; only Core's unit stops through `phis instance drain`.
    expect(first).not.toContain("ExecStop=");
    expect(() => buildSystemdUnit(site, settings, { ...hidden, instanceIndex: 2 })).toThrow(/0 to 1/);
  });

  it("loads the Site's key from its source root as the credential the Site reads, for every instance", () => {
    const credential = /^LoadCredential=phis-site-credential:(\S+)\/config\/phis-site-credential$/m;
    const first = buildSystemdUnit(site, settings, hidden).match(credential);
    const second = buildSystemdUnit(site, settings, { ...hidden, instanceIndex: 1 }).match(credential);
    expect(first?.[1]).toBeTruthy();
    expect(second?.[1]).toBe(first?.[1]);
    expect(buildSystemdUnit(site, settings, hidden)).not.toMatch(/internalToken|PHIS_TOKEN/);
  });

  it("loads the same credential file into the build unit as into the Site's units", () => {
    // `next build` runs the Site's code, which reads its key from $CREDENTIALS_DIRECTORY as the running Site does.
    const credentialLines = (unit: string) => unit.match(/^LoadCredential=.*$/gmu);
    const build = credentialLines(buildSystemdBuildUnit(site, settings, hidden));
    expect(build).toHaveLength(1);
    expect(credentialLines(buildSystemdUnit(site, settings, hidden))).toEqual(build);
    expect(credentialLines(buildSystemdUnit(site, numbered(settings, site.key, 2), hidden))).toEqual(build);
  });
});

describe("the account a Site's unit runs as (0.15)", () => {
  const core = { stageRoot: "/srv/phis/stages/prod", mediaRoots: ["/srv/phis/media", "/var/phis/media", "/srv/phis/media/"] };

  it("is phis with its own group unless sites.overrides.<key>.user and .group say otherwise", () => {
    expect(resolveSiteServiceAccount(site, settings)).toEqual({ user: PHIS_SITE_DEFAULT_USER, group: null });
    const own = { ...settings, overrides: { "acme-shop": { ...settings.overrides["acme-shop"], user: "phis-acme", group: "phis-acme" } } };
    expect(resolveSiteServiceAccount(site, own)).toEqual({ user: "phis-acme", group: "phis-acme" });

    const unit = buildSystemdUnit(site, own, hidden);
    expect(unit).toContain("[Service]\nUser=phis-acme\nGroup=phis-acme\nWorkingDirectory=");
    expect(buildSystemdUnit(site, numbered(own, "acme-shop", 2), hidden)).toContain("[Service]\nUser=phis-acme\nGroup=phis-acme\n");
    // Without them, as before: phis, and no Group= line.
    const plain = buildSystemdUnit(site, settings, hidden);
    expect(plain).toContain("[Service]\nUser=phis\nWorkingDirectory=");
    expect(plain).not.toContain("Group=");
  });

  it("reads the names strictly: no other type, no name a unit would misread, never root", () => {
    for (const user of ["", "Acme", "1acme", "acme shop", "acme\nUser=root", "a".repeat(33), 7, null]) {
      const wrong = { overrides: { "acme-shop": { user } } } as never;
      expect(() => resolveSiteServiceAccount(site, wrong)).toThrow(/sites\.overrides\.acme-shop\.user must be a Linux account name/u);
      expect(() => buildSystemdUnit(site, wrong, hidden)).toThrow(/must be a Linux account name/u);
    }
    expect(() => resolveSiteServiceAccount(site, { overrides: { "acme-shop": { user: "root" } } })).toThrow(/must not be root/u);
    expect(() => resolveSiteServiceAccount(site, { overrides: { "acme-shop": { group: "Web Server" } } }))
      .toThrow(/sites\.overrides\.acme-shop\.group must be a Linux account name/u);
    expect(resolveSiteServiceAccount(site, { overrides: { "acme-shop": { user: "_phis-site_1" } } }).user).toBe("_phis-site_1");
  });

  it("hardens both kinds of unit and hides the Core's directories from the Site", () => {
    const inaccessiblePaths = resolveSiteUnitInaccessiblePaths({ site, settings, ...core });
    expect(inaccessiblePaths).toEqual(["/srv/phis/media", "/srv/phis/stages/prod", "/var/phis/media"]);
    for (const unit of [
      buildSystemdUnit(site, settings, { inaccessiblePaths }),
      buildSystemdUnit(site, numbered({ basePort: 52000 }, "acme-shop", 2), { inaccessiblePaths }),
    ]) {
      expect(unit).toContain("NoNewPrivileges=yes\n");
      expect(unit).toContain("PrivateTmp=yes\n");
      expect(unit).toContain(
        "InaccessiblePaths=-/srv/phis/media\nInaccessiblePaths=-/srv/phis/stages/prod\nInaccessiblePaths=-/var/phis/media\n",
      );
      // What the Site reads stays open: its credential comes from systemd, its release from the instance path.
      expect(unit).toMatch(/^LoadCredential=phis-site-credential:\/srv\/phis\/sites\/acme-shop\/config\/phis-site-credential$/mu);
    }
    expect(() => buildSystemdUnit(site, settings)).toThrow(/inaccessiblePaths/u);
  });

  it("refuses a Core directory that holds the Site's own, and a path a unit cannot name", () => {
    expect(() => resolveSiteUnitInaccessiblePaths({ site, settings, stageRoot: "/srv/phis", mediaRoots: [] }))
      .toThrow(/acme-shop's \/srv\/phis\/sites\/acme-shop lies in \/srv\/phis/u);
    const pooled = { ...settings, staticPoolPathRoot: "/srv/phis/media/pools" };
    expect(() => resolveSiteUnitInaccessiblePaths({ site, settings: pooled, ...core })).toThrow(/static|pools/u);
    expect(() => resolveSiteUnitInaccessiblePaths({ site, settings, stageRoot: "relative/stage", mediaRoots: [] }))
      .toThrow(/no absolute path/u);
    expect(() => resolveSiteUnitInaccessiblePaths({ site, settings, stageRoot: "/srv/my stage", mediaRoots: [] }))
      .toThrow(/no absolute path/u);
    // A sibling whose name only begins like the Site's directory is no parent of it.
    expect(resolveSiteUnitInaccessiblePaths({ site, settings, stageRoot: "/srv/phis/sites/acme", mediaRoots: [null, ""] }))
      .toEqual(["/srv/phis/sites/acme"]);
  });
});

describe("the web server snippets behind TLS", () => {
  /*
   * A stage `phis proxy tls` serves over HTTPS: the Site's snippet for the same web server answers the
   * certificate challenge on 80, sends everything else to 443, and serves there with the Site's certificate.
   */
  it("serves nginx on 443 and redirects port 80, challenge excepted", () => {
    const plain = buildNginxConfig(site, settings);
    expect(plain).not.toContain("443");
    const tls = buildNginxConfig(site, settings, { tls: true });
    expect(tls).toContain("listen 443 ssl;");
    expect(tls).toContain("ssl_certificate /etc/letsencrypt/live/www.acme.test/fullchain.pem;");
    expect(tls).toContain("location ^~ /.well-known/acme-challenge/");
    expect(tls).toContain("certbot certonly --webroot -w /var/www/phis-acme -d www.acme.test");
    expect(tls).toContain("return 301 https://$host$request_uri;");
    // The proxy and the body limit move to the 443 server; port 80 only redirects.
    const [port80, port443] = tls.split("listen 443 ssl;");
    expect(port80).not.toContain("proxy_pass");
    expect(port443).toContain("proxy_pass http://phis_site_acme_shop;");
    expect(port443).toContain("client_max_body_size 2g;");
  });

  it("serves Apache on 443 and tells the runtime the request was encrypted", () => {
    const plain = buildApacheConfig(site, settings);
    expect(plain).not.toContain("*:443");
    expect(plain).not.toContain("X-Forwarded-Proto");
    const tls = buildApacheConfig(site, settings, { tls: true });
    const [port80, port443] = tls.split("<VirtualHost *:443>");
    expect(port80).toContain(String.raw`RedirectMatch permanent "^/(?!\.well-known/acme-challenge/)(.*)$" "https://www.acme.test/$1"`);
    expect(port80).not.toContain("ProxyPass");
    expect(port443).toContain("SSLCertificateFile /etc/letsencrypt/live/www.acme.test/fullchain.pem");
    expect(port443).toContain("ProxyPass / http://127.0.0.1:52007/");
    expect(port443).toContain('RequestHeader set X-Forwarded-Proto "https"');
  });
});

describe("compression and the build files on disk", () => {
  /*
   * `phis-site update` writes a `.br` and a `.gz` beside every file of the release's `.next/static`. The web
   * server sends those from disk, cached for good, and compresses the rest itself: the Site is asked for
   * no encoding, so it answers uncompressed and the web server can choose Brotli, which Next cannot.
   */
  it("nginx serves /_next/static/ from the Site's static pool with its compressed copies", () => {
    const config = buildNginxConfig(site, settings);

    expect(config).toContain("location ^~ /_next/static/ {\n    alias /srv/phis/sites/acme-shop/static-pool/_next/static/;");
    expect(config).toContain("gzip_static on;");
    expect(config).toContain('add_header Cache-Control "public, max-age=31536000, immutable";');
    expect(config.indexOf("location ^~ /_next/static/")).toBeLessThan(config.indexOf("location / {"));
  });

  it("nginx compresses what it proxies, gzip always and Brotli only where its snippet exists", () => {
    const config = buildNginxConfig(site, settings);

    expect(config).toContain('proxy_set_header Accept-Encoding "";');
    expect(config).toContain("gzip_proxied any;");
    expect(config).toMatch(/gzip_types [^;]*text\/x-component[^;]*application\/json/);
    // nginx implies text/html and warns about a duplicate.
    expect(config).not.toMatch(/gzip_types [^;]*text\/html/);
    // A pattern, which nginx skips when it matches nothing: without the module the file is never written.
    expect(config).toContain("include /etc/nginx/snippets/phis-brotli[.]conf;");
    expect(config).not.toMatch(/^\s*brotli/m);
    expect(config).toContain("#   brotli_static on;");
  });

  it("nginx proxies everything to a development server, which has no release", () => {
    const withSource = {
      ...settings,
      overrides: { "acme-shop": { ...settings.overrides["acme-shop"], source: { host: "localhost", port: 52031, path: "/opt/sites/acme" } } },
    };
    const config = buildNginxConfig(site, withSource, { useSource: true });

    expect(config).not.toContain("location ^~ /_next/static/");
    expect(config).toContain("location = /_next/webpack-hmr");
    expect(config).toContain("gzip on;");
  });

  it("serves the build files only from an instance on this host", () => {
    const remote = { overrides: { "acme-shop": { instances: [{ host: "10.0.0.2", port: 52017, path: "/srv/phis/instances/acme-shop" }] } } };

    expect(buildNginxConfig(site, remote)).not.toContain("location ^~ /_next/static/");
    expect(buildApacheConfig(site, remote)).not.toContain("/_next/static/ !");
    expect(buildCaddyConfig(site, remote)).not.toContain("handle_path /_next/static/");
  });

  it("Apache rewrites to the copy the browser accepts and labels it, and compresses the rest by filter", () => {
    for (const config of [buildApacheConfig(site, settings), buildApacheConfig(site, settings, { tls: true })]) {
      expect(config).toContain("a2enmod proxy proxy_http headers rewrite deflate");
      expect(config).toContain("Alias /_next/static/ /srv/phis/sites/acme-shop/static-pool/_next/static/");
      // The exclusion comes before the catch-all, or mod_proxy takes the request first.
      expect(config.indexOf("ProxyPass /_next/static/ !")).toBeLessThan(config.indexOf("ProxyPass / "));
      expect(config).toContain(String.raw`RewriteCond %{HTTP:Accept-Encoding} \bbr\b`);
      expect(config).toContain("RewriteCond %{REQUEST_FILENAME}.br -s");
      expect(config).toContain("RewriteRule ^(.+)$ $1.br [L]");
      expect(config).toContain("RewriteRule ^(.+)$ $1.gz [L]");
      expect(config).toContain("AddEncoding br .br");
      expect(config).toContain("RemoveType .br .gz");
      expect(config).toContain('Header set Cache-Control "public, max-age=31536000, immutable"');
      expect(config).toContain("AddOutputFilterByType BROTLI_COMPRESS;DEFLATE text/html ");
      expect(config).toContain("<IfModule !mod_brotli.c>");
      // The rewrite reads the header, so only the proxied requests lose it.
      expect(config).toContain('RequestHeader unset Accept-Encoding "expr=%{REQUEST_URI} !~ m#^/_next/static/#"');
    }
  });

  it("Caddy pools every instance, sends the precompressed copies and encodes the rest", () => {
    const config = buildCaddyConfig(site, settings);

    expect(config).toMatch(/^http:\/\/www\.acme\.test \{$/m);
    expect(config).toContain("handle_path /_next/static/* {\n\t\troot * /srv/phis/sites/acme-shop/static-pool/_next/static");
    expect(config).toContain("precompressed br gzip");
    expect(config).toContain('header Cache-Control "public, max-age=31536000, immutable"');
    expect(config).toContain("encode zstd gzip");
    expect(config).toContain("reverse_proxy 127.0.0.1:52007 10.0.0.2:52017 {");
    expect(config).toContain("header_up -Accept-Encoding");
    expect(config).toContain("compression off");
    // Below Node's 5 s, as the nginx pool's.
    expect(config).toContain("keepalive 4s");
    expect(buildCaddyConfig(site, settings, { tls: true })).toMatch(/^www\.acme\.test \{$/m);
  });
});

describe("the static pool's place", () => {
  it("lies in the Site's source directory, or under sites.staticPoolPathRoot", () => {
    expect(resolveSiteStaticPool(site, settings)).toBe("/srv/phis/sites/acme-shop/static-pool");
    expect(resolveSiteStaticPool(site, { ...settings, staticPoolPathRoot: "/var/lib/phis/pools/" })).toBe("/var/lib/phis/pools/acme-shop");
    // Every web server reads the same tree, the one an asset prefix would address.
    const pooled = { ...settings, staticPoolPathRoot: "/var/lib/phis/pools" };
    expect(buildNginxConfig(site, pooled)).toContain("alias /var/lib/phis/pools/acme-shop/_next/static/;");
    expect(buildApacheConfig(site, pooled)).toContain("Alias /_next/static/ /var/lib/phis/pools/acme-shop/_next/static/");
    expect(buildCaddyConfig(site, pooled)).toContain("root * /var/lib/phis/pools/acme-shop/_next/static");
  });
});

describe("several instances of a Site on one host (localInstances)", () => {
  const single = { basePort: 53000 };
  const two = numbered(single, "phisys", 2);
  const phisys: SiteDeploymentRecord = { id: 1, key: "phisys", name: "phisys.com", hostname: "dev.phisys.com" };

  it("numbers them from 1, each on its own port and link", () => {
    expect(resolveSiteLocalInstances(phisys, single, 3)).toEqual([
      { number: 1, host: "localhost", port: 53001, path: "/srv/phis/sites/phisys/current@1" },
      { number: 2, host: "localhost", port: 53101, path: "/srv/phis/sites/phisys/current@2" },
      { number: 3, host: "localhost", port: 53201, path: "/srv/phis/sites/phisys/current@3" },
    ]);
    for (const wrong of [0, 17, 1.5, Number.NaN]) {
      expect(() => resolveSiteLocalInstances(phisys, single, wrong)).toThrow(/1 to 16/u);
    }
    // Only on this host: an instance elsewhere is not one systemd here starts.
    const remote = { overrides: { phisys: { instances: [{ host: "10.0.0.2", port: 53001, path: "/srv/phis/instances/phisys" }] } } };
    expect(() => resolveSiteLocalInstances(phisys, remote, 2)).toThrow(/runs on 10\.0\.0\.2/u);
  });

  it("is one systemd template unit whose instance number picks the port", () => {
    const unit = buildSystemdUnit(phisys, two, hidden);

    expect(unit).toContain("# /etc/systemd/system/phis-site-phisys@.service");
    expect(unit).toContain("systemctl enable --now phis-site-phisys@1 phis-site-phisys@2");
    expect(unit).toContain("WorkingDirectory=/srv/phis/sites/phisys/current@%i\n");
    expect(unit).toContain("Environment=PHIS_SITE_PORT_1=53001 PHIS_SITE_PORT_2=53101\n");
    expect(unit).toContain("Environment=PHIS_SITE_INSTANCE=%i\n");
    // A number not listed refuses to start instead of taking Next's port 3000.
    expect(unit).toContain('ExecStartPre=/usr/bin/test -n "${PHIS_SITE_PORT_%i}"');
    expect(unit).toContain("ExecStart=/usr/bin/env PORT=${PHIS_SITE_PORT_%i} /usr/bin/node server.js");
    expect(unit).toContain("RuntimeDirectory=phis-site-phisys@%i\n");
    expect(unit).toContain("LoadCredential=phis-site-credential:/srv/phis/sites/phisys/config/phis-site-credential");
    expect(unit).toContain("SuccessExitStatus=143");
    expect(unit).toMatch(/^TimeoutStopSec=\d+$/mu);
    expect(unit).not.toContain("Environment=PORT=");
    expect(() => buildSystemdUnit(phisys, two, { ...hidden, instanceIndex: 0 })).toThrow(/numbered ones/u);
  });

  it("gives the single unit its drain directory and a graceful stop as well", () => {
    const unit = buildSystemdUnit(phisys, single, hidden);
    expect(unit).toContain("RuntimeDirectory=phis-site-phisys\n");
    expect(unit).toContain("SuccessExitStatus=143");
    expect(unit).not.toContain("PHIS_SITE_INSTANCE");
  });

  it("pools the numbered instances in every web server, and Apache and Caddy probe their readiness", () => {
    const nginx = buildNginxConfig(phisys, two);
    expect(nginx).toContain("  server 127.0.0.1:53001 max_fails=1 fail_timeout=10s;\n  server 127.0.0.1:53101 max_fails=1 fail_timeout=10s;");
    expect(nginx).toContain("keepalive_timeout 4s;");
    expect(nginx).toContain("alias /srv/phis/sites/phisys/static-pool/_next/static/;");

    const apache = buildApacheConfig(phisys, two, { tls: true });
    expect(apache).toContain("a2enmod proxy proxy_http proxy_balancer lbmethod_byrequests proxy_hcheck headers rewrite deflate");
    expect(apache).toContain('<Proxy "balancer://phis_site_phisys">');
    expect(apache).toContain(
      "BalancerMember http://127.0.0.1:53101 ttl=4 hcmethod=GET hcuri=/api/site/ready hcinterval=5 hcpasses=1 hcfails=1",
    );
    expect(apache).toContain("ProxyPass / balancer://phis_site_phisys/");
    expect(apache.indexOf("ProxyPass /_next/static/ !")).toBeLessThan(apache.indexOf("ProxyPass / balancer"));
    // One instance needs no balancer; its connections close below Node's keep-alive all the same.
    expect(buildApacheConfig(phisys, single)).toContain("ProxyPass / http://127.0.0.1:53001/ ttl=4");

    const caddy = buildCaddyConfig(phisys, two);
    expect(caddy).toContain("reverse_proxy 127.0.0.1:53001 127.0.0.1:53101 {");
    expect(caddy).toContain("health_uri /api/site/ready");
    expect(buildCaddyConfig(phisys, single)).not.toContain("health_uri");
  });

  it("names instance n's runtime directory with @, so no other Site's key can end the same", () => {
    expect(resolveSiteRuntimeDirectoryName("shop", 2)).toBe("phis-site-shop@2");
    expect(resolveSiteRuntimeDirectoryName("shop-2")).toBe("phis-site-shop-2");
    expect(resolveSiteRuntimeDirectoryName("shop", 2)).not.toBe(resolveSiteRuntimeDirectoryName("shop-2"));
  });

  it("lets Caddy try the next instance for 5 s when one cannot be reached", () => {
    for (const caddy of [buildCaddyConfig(phisys, two), buildCaddyConfig(phisys, single)]) {
      expect(caddy).toMatch(/reverse_proxy [^\n]+ \{\n\t+lb_policy round_robin\n\t+lb_try_duration 5s\n/u);
    }
  });

  it("answers the readiness route to this host only, in every web server", () => {
    const nginx = buildNginxConfig(phisys, two);
    expect(nginx).toMatch(/location = \/api\/site\/ready \{\n\s+allow 127\.0\.0\.1;\n\s+allow ::1;\n\s+deny all;\n\s+proxy_pass http:\/\/phis_site_phisys;/u);
    // Before the catch-all, which would otherwise answer it.
    expect(nginx.indexOf("location = /api/site/ready")).toBeLessThan(nginx.indexOf("location / {"));

    for (const apache of [buildApacheConfig(phisys, two), buildApacheConfig(phisys, single, { tls: true })]) {
      expect(apache).toMatch(/<Location "\/api\/site\/ready">\n\s+Require local\n\s+<\/Location>/u);
    }
    // Apache's own probe asks each member directly and is untouched.
    expect(buildApacheConfig(phisys, two)).toContain("hcuri=/api/site/ready");

    for (const caddy of [buildCaddyConfig(phisys, two), buildCaddyConfig(phisys, single)]) {
      expect(caddy).toMatch(/@phis_local_only \{\n\t\tpath \/api\/site\/ready\n\t\tnot remote_ip 127\.0\.0\.1 ::1\n\t\}/u);
      // Inside the handle that proxies, before the proxy (Caddy orders respond before reverse_proxy anyway).
      expect(caddy).toMatch(/handle \{\n\t\trespond @phis_local_only 403\n/u);
    }
    // Without a static pool the respond stands at the site's top level.
    const remote = { overrides: { phisys: { instances: [{ host: "10.0.0.2", port: 53001, path: "/srv/phis/instances/phisys" }] } } };
    expect(buildCaddyConfig(phisys, remote)).toMatch(/^\trespond @phis_local_only 403$/mu);
  });
});

describe("a Site's paths from the configuration alone", () => {
  it("needs only the key: source, static pool and the instance paths on this host", () => {
    const configured = {
      sourcePathRoot: "/data/sites/",
      overrides: { other: { instances: [{ host: "localhost", path: "/elsewhere/other" }, { host: "10.0.0.9", path: "/remote/other" }] } },
    };
    expect(resolveSiteSourcePath({ key: "acme" }, configured)).toBe("/data/sites/acme");
    expect(resolveSiteStaticPool({ key: "acme" }, configured)).toBe("/data/sites/acme/static-pool");
    expect(resolveSiteLocalInstancePaths({ key: "acme" }, configured)).toEqual(["/data/sites/acme/current"]);
    // Only the local ones: a path on another host runs nothing here.
    expect(resolveSiteLocalInstancePaths({ key: "other" }, configured)).toEqual(["/elsewhere/other"]);
    // The same paths the Site row gives.
    expect(resolveSiteLocalInstancePaths(site, settings)).toEqual(["/srv/phis/instances/acme-shop"]);
  });
});

describe("what root puts on a Site's host", () => {
  const limited = {
    basePort: 52000,
    limits: { memoryMaxMb: 3072, instanceMemoryMaxMb: 1024, buildMemoryMaxMb: 2048, cpuQuotaPercent: 200, tasksMax: 512 },
    overrides: { acme: { user: "phis-acme" } },
  };
  const acme: SiteDeploymentRecord = { id: 3, key: "acme", name: "Acme", hostname: "acme.test" };
  const dashed: SiteDeploymentRecord = { id: 4, key: "shop-2", name: "Shop 2", hostname: "shop2.test" };

  it("runs the Site's units from its own link, in its slice, with a start limit", () => {
    const unit = buildSystemdUnit(acme, limited, hidden);
    expect(unit).toContain("WorkingDirectory=/srv/phis/sites/acme/current\nSlice=phis-site-acme.slice\nMemoryHigh=993M\nMemoryMax=1024M\nMemorySwapMax=0\n");
    expect(unit).toContain("StartLimitIntervalSec=60\nStartLimitBurst=10\n");
    expect(unit).toContain("Restart=always\nRestartSec=2\n");
    expect(buildSystemdUnit(acme, { basePort: 52000 }, hidden)).not.toContain("MemoryMax");
  });

  it("writes a - of the key as \\x2d in the slice's name, so no Site's slice lies inside another's", () => {
    expect(resolveSiteSliceName("shop-2")).toBe("phis-site-shop\\x2d2.slice");
    expect(buildSystemdUnit(dashed, limited, hidden)).toContain("Slice=phis-site-shop\\x2d2.slice\n");
    expect(buildSystemdSlice(acme, limited)).toBe(`# /etc/systemd/system/phis-site-acme.slice
[Unit]
Description=Acme site

[Slice]
MemoryMax=3072M
MemorySwapMax=0
CPUQuota=200%
TasksMax=512
`);
    expect(buildSystemdSlice(acme, {})).toContain("[Slice]\n");
  });

  it("builds in a unit of its own, which no other Site's units can be named like", () => {
    expect(buildSystemdBuildUnit(acme, limited, { inaccessiblePaths: ["/srv/phis/stages/prod"] })).toBe(`# /etc/systemd/system/phis-site-acme@build.service
[Unit]
Description=Acme site build

[Service]
Type=oneshot
User=phis-acme
WorkingDirectory=/srv/phis/sites/acme
Slice=phis-site-acme.slice
MemoryMax=2048M
MemorySwapMax=0
OOMScoreAdjust=500
# The Site's transport key (phis site credential), read by the Site from $CREDENTIALS_DIRECTORY/phis-site-credential.
LoadCredential=phis-site-credential:/srv/phis/sites/acme/config/phis-site-credential
# The Site gains no privileges, has its own /tmp and sees none of the Core's directories.
NoNewPrivileges=yes
PrivateTmp=yes
InaccessiblePaths=-/srv/phis/stages/prod
Environment=npm_config_cache=/srv/phis/sites/acme/.phis/npm-cache
ExecStart=/usr/bin/phis-site build-run acme
# A kill for lack of memory is written to the journal and kept for Core.
Environment=PHIS_SITE_MEMORY_KILLS_FILE=/srv/phis/sites/acme/.phis/memory-kills
OOMPolicy=stop
ExecStopPost=-/bin/sh -c 'test "$$SERVICE_RESULT" = oom-kill || exit 0; t=$$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ); h=$$(uname -n); echo "phis: unit build was ended for lack of memory on $$h at $$t."; echo "$$t build $$h" >> "$$PHIS_SITE_MEMORY_KILLS_FILE"'
# Up to 5000 s waiting for a free build slot of the host, plus 5400 s for the build.
TimeoutStartSec=10400
`);
    expect(resolveSiteBuildUnitName("acme")).not.toBe("phis-site-acme-build.service");
  });

  it("sets the soft limit for instances only, forbids swap beside every hard limit, and writes no line without a limit", () => {
    const single = buildSystemdUnit(acme, limited, hidden);
    const template = buildSystemdUnit(acme, numbered(limited, "acme", 2), hidden);
    const build = buildSystemdBuildUnit(acme, limited, hidden);
    const slice = buildSystemdSlice(acme, limited);
    for (const unit of [single, template]) expect(unit).toContain("MemoryHigh=993M\nMemoryMax=1024M\nMemorySwapMax=0\n");
    for (const unit of [build, slice]) expect(unit).not.toContain("MemoryHigh");
    for (const unit of [single, template, build, slice]) {
      expect(unit.match(/^MemorySwapMax=0$/gmu)).toHaveLength(unit.match(/^MemoryMax=/gmu)!.length);
    }
    for (const unit of [
      buildSystemdUnit(acme, { basePort: 52000 }, hidden),
      buildSystemdUnit(acme, numbered({ basePort: 52000 }, "acme", 2), hidden),
      buildSystemdBuildUnit(acme, { basePort: 52000 }, hidden),
      buildSystemdSlice(acme, { basePort: 52000 }),
    ]) {
      expect(unit).not.toMatch(/Memory(High|Max|SwapMax)=/u);
    }
  });

  it("records a kill for lack of memory in all three units, and nothing on any other end", () => {
    const units = {
      single: buildSystemdUnit(acme, { basePort: 52000 }, hidden),
      "%i": buildSystemdUnit(acme, numbered({ basePort: 52000 }, "acme", 2), hidden),
      build: buildSystemdBuildUnit(acme, { basePort: 52000 }, hidden),
    };
    const directory = mkdtempSync(path.join(tmpdir(), "phis-memory-kills-"));
    try {
      for (const [name, unit] of Object.entries(units)) {
        expect(unit).toContain("Environment=PHIS_SITE_MEMORY_KILLS_FILE=/srv/phis/sites/acme/.phis/memory-kills\nOOMPolicy=stop\n");
        const written = /^ExecStopPost=-\/bin\/sh -c '([^'\n]*)'$/mu.exec(unit)![1]!;
        // Every `$` and `%` doubled, but for the instance specifier.
        expect(written.replace(/\$\$|%%|%i/gu, "")).not.toMatch(/[$%]/u);
        // As systemd hands it to the shell, for instance 2.
        const script = written.replace(/\$\$/gu, "$").replace(/%%/gu, "%").replace(/%i/gu, "2");
        const file = path.join(directory, `kills-${name}`);
        const run = (result: string) => execFileSync("/bin/sh", ["-c", script], {
          env: { NODE_ENV: "test", PATH: "/usr/bin:/bin", SERVICE_RESULT: result, PHIS_SITE_MEMORY_KILLS_FILE: file }, encoding: "utf8",
        });
        for (const result of ["success", "exit-code", "signal", "timeout"]) expect(run(result)).toBe("");
        expect(() => readFileSync(file)).toThrow();
        const printed = run("oom-kill");
        run("oom-kill");
        const id = name === "%i" ? "2" : name;
        expect(printed.trim().split("\n")).toHaveLength(1);
        expect(printed).toContain(`unit ${id} was ended for lack of memory`);
        const lines = readFileSync(file, "utf8").trimEnd().split("\n");
        expect(lines).toHaveLength(2);
        expect(lines[0]).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ ${id} \\S+$`, "u"));
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("lets the Site's account restart its own units and start its build, nothing else", () => {
    const rule = buildPolkitRule(acme, limited);
    expect(rule).toContain('subject.user !== "phis-acme"');
    expect(rule).toContain("/^phis-site-acme(@[0-9]+)?\\.service$/.test(unit) && verb === \"restart\"");
    expect(rule).toContain('unit === "phis-site-acme@build.service" && (verb === "start" || verb === "stop")');
    const unitPattern = /^phis-site-acme(@[0-9]+)?\.service$/u;
    expect(unitPattern.test("phis-site-acme-build.service")).toBe(false);
  });

  it("states the host file phis-site reads, for one instance and for several", () => {
    expect(buildSiteHostFile(acme, limited)).toEqual({
      formatVersion: 1,
      siteKey: "acme",
      sourcePath: "/srv/phis/sites/acme",
      staticPoolPath: "/srv/phis/sites/acme/static-pool",
      staticPoolReleases: 3,
      buildUnit: "phis-site-acme@build.service",
      instances: [{
        id: "single", port: 52003, linkPath: "/srv/phis/sites/acme/current",
        unit: "phis-site-acme.service", runtimeDirectory: "/run/phis-site-acme",
      }],
    });
    expect(buildSiteHostFile(acme, numbered(limited, "acme", 2)).instances).toEqual([
      { id: "1", port: 52003, linkPath: "/srv/phis/sites/acme/current@1", unit: "phis-site-acme@1.service", runtimeDirectory: "/run/phis-site-acme@1" },
      { id: "2", port: 52103, linkPath: "/srv/phis/sites/acme/current@2", unit: "phis-site-acme@2.service", runtimeDirectory: "/run/phis-site-acme@2" },
    ]);
  });

  it("reads localInstances, limits and cliPath strictly", () => {
    for (const localInstances of [0, 17, 1.5, "2"]) {
      expect(() => resolveSiteLocalInstanceCount(acme, { overrides: { acme: { localInstances } } } as never)).toThrow(/localInstances/u);
    }
    expect(() => resolveSiteLimits(acme, { limits: { memoryMaxMb: 0 } })).toThrow(/sites\.limits\.memoryMaxMb/u);
    expect(() => resolveSiteLimits(acme, { overrides: { acme: { limits: { memory: 1 } } } } as never)).toThrow(/not a limit/u);
    expect(resolveSiteLimits(acme, { limits: { tasksMax: 100 }, overrides: { acme: { limits: { tasksMax: 200 } } } })).toEqual({ tasksMax: 200 });
    for (const cliPath of ["phis-site", "/usr/bin/phis site", "/usr/bin/x\nUser=root"]) {
      expect(() => resolveSiteCliPath(acme, { overrides: { acme: { cliPath } } })).toThrow(/cliPath/u);
    }
  });
});

/* Keys hold `.` and `_` beside `-`, and no template may let one Site's reach another's. */
describe("Sites keyed shop.a, shop-a and shop_a", () => {
  const keys = ["shop.a", "shop-a", "shop_a"];
  const keyed = keys.map((key, index) => ({ id: index + 1, key, name: "Shop", hostname: `${index}.shop.test` }));

  it("each gets a polkit rule that restarts its own units alone", () => {
    for (const own of keyed) {
      const pattern = /if \(\/(.+)\/\.test\(unit\)/u.exec(buildPolkitRule(own))![1]!;
      for (const key of keys) {
        for (const unit of [`phis-site-${key}.service`, `phis-site-${key}@2.service`]) {
          expect([own.key, unit, new RegExp(pattern, "u").test(unit)]).toEqual([own.key, unit, key === own.key]);
        }
      }
    }
  });

  it("each gets unit, slice and build names and web server names of its own", () => {
    for (const read of [
      (own: SiteDeploymentRecord) => resolveSiteSliceName(own.key),
      (own: SiteDeploymentRecord) => resolveSiteBuildUnitName(own.key),
      (own: SiteDeploymentRecord) => resolveSiteRuntimeDirectoryName(own.key),
      (own: SiteDeploymentRecord) => /upstream (\S+) \{/u.exec(buildNginxConfig(own))![1]!.toLowerCase(),
    ]) {
      expect(new Set(keyed.map(read)).size).toBe(keys.length);
    }
    for (const own of keyed) expect(/upstream (\S+) \{/u.exec(buildNginxConfig(own))![1]).toMatch(/^[a-z0-9_]+$/u);
    // Keys without `.` and `_` keep the name they had.
    expect(buildNginxConfig(keyed[1]!)).toContain("upstream phis_site_shop_a {");
  });
});

describe("what a unit would read as something else", () => {
  const own: SiteDeploymentRecord = { id: 3, key: "shop", name: "Shop", hostname: "shop.test" };

  it.each(["/srv/my sites/shop", "/srv/sites/100%", "/srv/sites/$HOME", "relative/shop", '/srv/"shop"'])(
    "refuses the source path %s in every unit",
    (path) => {
      const wrong = { overrides: { shop: { source: { path } } } };
      expect(() => buildSystemdBuildUnit(own, wrong, hidden)).toThrow(/absolute path without blanks/u);
      expect(() => buildSystemdUnit(own, wrong, hidden)).toThrow(/absolute path without blanks/u);
      expect(() => buildSystemdUnit(own, numbered(wrong, "shop", 2), hidden)).toThrow(/absolute path without blanks/u);
    },
  );

  it("refuses such an instance path", () => {
    const wrong = { overrides: { shop: { instances: [{ path: "/srv/a b" }] } } };
    expect(() => buildSystemdUnit(own, wrong, hidden)).toThrow(/instance path/u);
  });

  it("keeps a Site's name from adding lines or specifiers to a unit", () => {
    const named = { ...own, name: "A\n[Service]\nUser=root\r\n100% \\" };
    for (const unit of [buildSystemdUnit(named, {}, hidden), buildSystemdBuildUnit(named, {}, hidden), buildSystemdSlice(named)]) {
      expect(unit).not.toMatch(/^User=root/mu);
      expect(unit).toMatch(/^Description=A \[Service\] User=root 100%% /mu);
    }
  });
});
