import { describe, expect, it } from "vitest";

import {
  buildApacheConfig,
  buildCaddyConfig,
  buildNginxConfig,
  buildSystemdUnit,
  PHIS_SITE_DEFAULT_USER,
  resolveSiteLocalInstancePaths,
  resolveSiteLocalInstances,
  resolveSiteRuntimeDirectoryName,
  resolveSiteServiceAccount,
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
    expect(first).not.toContain("ExecStop");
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
});

describe("the account a Site's unit runs as (0.15)", () => {
  const core = { stageRoot: "/srv/phis/stages/prod", mediaRoots: ["/srv/phis/media", "/var/phis/media", "/srv/phis/media/"] };

  it("is phis with its own group unless sites.overrides.<key>.user and .group say otherwise", () => {
    expect(resolveSiteServiceAccount(site, settings)).toEqual({ user: PHIS_SITE_DEFAULT_USER, group: null });
    const own = { ...settings, overrides: { "acme-shop": { ...settings.overrides["acme-shop"], user: "phis-acme", group: "phis-acme" } } };
    expect(resolveSiteServiceAccount(site, own)).toEqual({ user: "phis-acme", group: "phis-acme" });

    const unit = buildSystemdUnit(site, own, hidden);
    expect(unit).toContain("[Service]\nUser=phis-acme\nGroup=phis-acme\nWorkingDirectory=");
    expect(buildSystemdUnit(site, own, { ...hidden, instances: 2 })).toContain("[Service]\nUser=phis-acme\nGroup=phis-acme\n");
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
      buildSystemdUnit(site, { basePort: 52000 }, { inaccessiblePaths, instances: 2 }),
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
   * `phis update` writes a `.br` and a `.gz` beside every file of the release's `.next/static`. The web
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

describe("several instances of a Site on one host (--instances)", () => {
  const single = { basePort: 53000 };
  const phisys: SiteDeploymentRecord = { id: 1, key: "phisys", name: "phisys.com", hostname: "dev.phisys.com" };

  it("numbers them from 1, each on its own port and link", () => {
    expect(resolveSiteLocalInstances(phisys, single, 3)).toEqual([
      { number: 1, host: "localhost", port: 53001, path: "/srv/phis/instances/phisys@1" },
      { number: 2, host: "localhost", port: 53101, path: "/srv/phis/instances/phisys@2" },
      { number: 3, host: "localhost", port: 53201, path: "/srv/phis/instances/phisys@3" },
    ]);
    for (const wrong of [0, 17, 1.5, Number.NaN]) {
      expect(() => resolveSiteLocalInstances(phisys, single, wrong)).toThrow(/1 to 16/u);
    }
    // Only on this host: an instance elsewhere is not one systemd here starts.
    const remote = { overrides: { phisys: { instances: [{ host: "10.0.0.2", port: 53001, path: "/srv/phis/instances/phisys" }] } } };
    expect(() => resolveSiteLocalInstances(phisys, remote, 2)).toThrow(/runs on 10\.0\.0\.2/u);
  });

  it("is one systemd template unit whose instance number picks the port", () => {
    const unit = buildSystemdUnit(phisys, single, { ...hidden, instances: 2 });

    expect(unit).toContain("# /etc/systemd/system/phis-site-phisys@.service");
    expect(unit).toContain("systemctl enable --now phis-site-phisys@1 phis-site-phisys@2");
    expect(unit).toContain("WorkingDirectory=/srv/phis/instances/phisys@%i\n");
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
    expect(() => buildSystemdUnit(phisys, single, { ...hidden, instances: 2, instanceIndex: 0 })).toThrow(/one of them/u);
  });

  it("gives the single unit its drain directory and a graceful stop as well", () => {
    const unit = buildSystemdUnit(phisys, single, hidden);
    expect(unit).toContain("RuntimeDirectory=phis-site-phisys\n");
    expect(unit).toContain("SuccessExitStatus=143");
    expect(unit).not.toContain("PHIS_SITE_INSTANCE");
  });

  it("pools the numbered instances in every web server, and Apache and Caddy probe their readiness", () => {
    const nginx = buildNginxConfig(phisys, single, { instances: 2 });
    expect(nginx).toContain("  server 127.0.0.1:53001 max_fails=1 fail_timeout=10s;\n  server 127.0.0.1:53101 max_fails=1 fail_timeout=10s;");
    expect(nginx).toContain("keepalive_timeout 4s;");
    expect(nginx).toContain("alias /srv/phis/sites/phisys/static-pool/_next/static/;");

    const apache = buildApacheConfig(phisys, single, { instances: 2, tls: true });
    expect(apache).toContain("a2enmod proxy proxy_http proxy_balancer lbmethod_byrequests proxy_hcheck headers rewrite deflate");
    expect(apache).toContain('<Proxy "balancer://phis_site_phisys">');
    expect(apache).toContain(
      "BalancerMember http://127.0.0.1:53101 ttl=4 hcmethod=GET hcuri=/api/site/ready hcinterval=5 hcpasses=1 hcfails=1",
    );
    expect(apache).toContain("ProxyPass / balancer://phis_site_phisys/");
    expect(apache.indexOf("ProxyPass /_next/static/ !")).toBeLessThan(apache.indexOf("ProxyPass / balancer"));
    // One instance needs no balancer; its connections close below Node's keep-alive all the same.
    expect(buildApacheConfig(phisys, single)).toContain("ProxyPass / http://127.0.0.1:53001/ ttl=4");

    const caddy = buildCaddyConfig(phisys, single, { instances: 2 });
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
    for (const caddy of [buildCaddyConfig(phisys, single, { instances: 2 }), buildCaddyConfig(phisys, single)]) {
      expect(caddy).toMatch(/reverse_proxy [^\n]+ \{\n\t+lb_policy round_robin\n\t+lb_try_duration 5s\n/u);
    }
  });

  it("answers the readiness route to this host only, in every web server", () => {
    const nginx = buildNginxConfig(phisys, single, { instances: 2 });
    expect(nginx).toMatch(/location = \/api\/site\/ready \{\n\s+allow 127\.0\.0\.1;\n\s+allow ::1;\n\s+deny all;\n\s+proxy_pass http:\/\/phis_site_phisys;/u);
    // Before the catch-all, which would otherwise answer it.
    expect(nginx.indexOf("location = /api/site/ready")).toBeLessThan(nginx.indexOf("location / {"));

    for (const apache of [buildApacheConfig(phisys, single, { instances: 2 }), buildApacheConfig(phisys, single, { tls: true })]) {
      expect(apache).toMatch(/<Location "\/api\/site\/ready">\n\s+Require local\n\s+<\/Location>/u);
    }
    // Apache's own probe asks each member directly and is untouched.
    expect(buildApacheConfig(phisys, single, { instances: 2 })).toContain("hcuri=/api/site/ready");

    for (const caddy of [buildCaddyConfig(phisys, single, { instances: 2 }), buildCaddyConfig(phisys, single)]) {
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
      instancePathRoot: "/data/instances",
      overrides: { other: { instances: [{ host: "localhost", path: "/elsewhere/other" }, { host: "10.0.0.9", path: "/remote/other" }] } },
    };
    expect(resolveSiteSourcePath({ key: "acme" }, configured)).toBe("/data/sites/acme");
    expect(resolveSiteStaticPool({ key: "acme" }, configured)).toBe("/data/sites/acme/static-pool");
    expect(resolveSiteLocalInstancePaths({ key: "acme" }, configured)).toEqual(["/data/instances/acme"]);
    // Only the local ones: a path on another host runs nothing here.
    expect(resolveSiteLocalInstancePaths({ key: "other" }, configured)).toEqual(["/elsewhere/other"]);
    // The same paths the Site row gives.
    expect(resolveSiteLocalInstancePaths(site, settings)).toEqual(["/srv/phis/instances/acme-shop"]);
  });
});
