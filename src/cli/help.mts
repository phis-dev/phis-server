import { PHIS_COMMAND_FLAGS } from "./argv.mts";

/**
 * Where each `phis` command runs and whose it is (SPLIT-HOST-AND-SITE-CLI.md, G2 and G9), and the help
 * one command prints (`phis <command> --help`).
 *
 * `host` is the machine the command needs: `core` the Core host (database, stage configuration,
 * secrets), `edge` the web server that answers the public names; what runs on a Site's host is `phis-site`
 * (package `@phis/site-cli`), not this program. `role` is whose the command is: `site` marks what concerns
 * one Site's own administration, `operator` what stays the operator's -- Add-ons, schema, secrets, instances, the web server. `src/cli/help.test.ts`
 * holds this table to the flag table, so a command cannot be added without saying where it runs.
 */

export type PhisCommandHost = "core" | "edge";
export type PhisCommandRole = "operator" | "site";

export const PHIS_COMMAND_HOSTS: Record<string, { host: PhisCommandHost; role: PhisCommandRole }> = {
  "config": { host: "core", role: "operator" },
  "config paths": { host: "core", role: "operator" },
  "config validate": { host: "core", role: "operator" },
  "config init-keys": { host: "core", role: "operator" },
  "setup enable": { host: "core", role: "operator" },
  "setup disable": { host: "core", role: "operator" },
  "setup status": { host: "core", role: "operator" },
  "install": { host: "core", role: "operator" },
  "proxy config": { host: "edge", role: "operator" },
  "proxy tls": { host: "edge", role: "operator" },
  "schema check": { host: "core", role: "operator" },
  "schema apply": { host: "core", role: "operator" },
  "schema drop": { host: "core", role: "operator" },
  "db drop": { host: "core", role: "operator" },
  "stage remove": { host: "core", role: "operator" },
  "db bootstrap": { host: "core", role: "operator" },
  "site list": { host: "core", role: "operator" },
  "site add": { host: "core", role: "operator" },
  "site set": { host: "core", role: "operator" },
  "site enable": { host: "core", role: "operator" },
  "site disable": { host: "core", role: "operator" },
  "site del": { host: "core", role: "operator" },
  "locale list": { host: "core", role: "operator" },
  "locale add": { host: "core", role: "operator" },
  "locale del": { host: "core", role: "operator" },
  "site locale add": { host: "core", role: "site" },
  "site locale del": { host: "core", role: "site" },
  "site member add": { host: "core", role: "site" },
  "site role set": { host: "core", role: "site" },
  "site export": { host: "core", role: "site" },
  "site import": { host: "core", role: "site" },
  "area show": { host: "core", role: "site" },
  "area modules": { host: "core", role: "site" },
  "area set": { host: "core", role: "site" },
  "area revert": { host: "core", role: "site" },
  "theme use": { host: "core", role: "site" },
  "site admin": { host: "core", role: "site" },
  "site user": { host: "core", role: "operator" },
  "user delete": { host: "core", role: "site" },
  "user reset-second-factor": { host: "core", role: "site" },
  "site customer-numbers assign": { host: "core", role: "operator" },
  "site credential issue": { host: "core", role: "operator" },
  "site credential rotate": { host: "core", role: "operator" },
  "site credential revoke": { host: "core", role: "operator" },
  "site credential list": { host: "core", role: "operator" },
  "site credential add": { host: "core", role: "operator" },
  "site token issue": { host: "core", role: "operator" },
  "site token list": { host: "core", role: "operator" },
  "site token revoke": { host: "core", role: "operator" },
  "site builds list": { host: "core", role: "operator" },
  "site builds forget": { host: "core", role: "operator" },
  "site well-known set": { host: "core", role: "site" },
  "site well-known list": { host: "core", role: "site" },
  "site well-known remove": { host: "core", role: "site" },
  "site config set source": { host: "core", role: "operator" },
  "site config set user": { host: "core", role: "operator" },
  "site config set limits": { host: "core", role: "operator" },
  "site config set instances": { host: "core", role: "operator" },
  "site config add": { host: "core", role: "operator" },
  "site config del": { host: "core", role: "operator" },
  "site config nginx": { host: "edge", role: "operator" },
  "site config apache": { host: "edge", role: "operator" },
  "site config caddy": { host: "edge", role: "operator" },
  "site config systemd": { host: "core", role: "operator" },
  "site config slice": { host: "core", role: "operator" },
  "site config build": { host: "core", role: "operator" },
  "site config polkit": { host: "core", role: "operator" },
  "site config host": { host: "core", role: "operator" },
  "site config bundle": { host: "core", role: "operator" },
  "site config docker-compose": { host: "core", role: "operator" },
  "site config runtime": { host: "core", role: "operator" },
  "addon list": { host: "core", role: "operator" },
  "addon check": { host: "core", role: "operator" },
  "addon install": { host: "core", role: "operator" },
  "addon upgrade": { host: "core", role: "operator" },
  "addon migrate": { host: "core", role: "operator" },
  "addon enable": { host: "core", role: "operator" },
  "addon disable": { host: "core", role: "operator" },
  "addon reconcile": { host: "core", role: "operator" },
  "addon remove": { host: "core", role: "operator" },
  "addon purge": { host: "core", role: "operator" },
  "addon forget": { host: "core", role: "operator" },
  "addon requests list": { host: "core", role: "operator" },
  "addon requests answer": { host: "core", role: "operator" },
  "addon requests decline": { host: "core", role: "operator" },
  "addon site": { host: "core", role: "operator" },
  "addon config": { host: "core", role: "site" },
  "grant show": { host: "core", role: "site" },
  "grant set": { host: "core", role: "site" },
  "grant remove": { host: "core", role: "site" },
  "grant team": { host: "core", role: "site" },
  "addon owner": { host: "core", role: "operator" },
  "addon storage": { host: "core", role: "operator" },
  "addon job": { host: "core", role: "operator" },
  "addon jobs": { host: "core", role: "operator" },
  "addon commands": { host: "core", role: "operator" },
  "addon command": { host: "core", role: "operator" },
  "addon users": { host: "core", role: "operator" },
  "addon access-log": { host: "core", role: "operator" },
  "mail drain": { host: "core", role: "operator" },
  "email test": { host: "core", role: "operator" },
  "storage list": { host: "core", role: "operator" },
  "storage add": { host: "core", role: "operator" },
  "storage set": { host: "core", role: "operator" },
  "storage use": { host: "core", role: "operator" },
  "storage disable": { host: "core", role: "operator" },
  "storage enable": { host: "core", role: "operator" },
  "storage del": { host: "core", role: "operator" },
  "storage cors": { host: "core", role: "operator" },
  "storage probe": { host: "core", role: "operator" },
  "cdn attach": { host: "core", role: "operator" },
  "cdn detach": { host: "core", role: "operator" },
  "cdn publish": { host: "core", role: "operator" },
  "cdn list": { host: "core", role: "operator" },
  "cdn withdraw": { host: "core", role: "operator" },
  "cdn check": { host: "core", role: "operator" },
  "cdn access": { host: "core", role: "operator" },
  "cdn grants": { host: "core", role: "operator" },
  "cdn import-hosts list": { host: "core", role: "operator" },
  "cdn import-hosts add": { host: "core", role: "operator" },
  "cdn import-hosts remove": { host: "core", role: "operator" },
  "cdn nginx": { host: "edge", role: "operator" },
  "cdn tls": { host: "edge", role: "operator" },
  "cdn rotate-secret": { host: "edge", role: "operator" },
  "api nginx": { host: "edge", role: "operator" },
  "api tls": { host: "edge", role: "operator" },
  "transport nginx": { host: "edge", role: "operator" },
  "transport apache": { host: "edge", role: "operator" },
  "transport caddy": { host: "edge", role: "operator" },
  "transport tls": { host: "edge", role: "operator" },
  "payment profile list": { host: "core", role: "operator" },
  "payment profile add": { host: "core", role: "operator" },
  "payment profile set": { host: "core", role: "operator" },
  "payment profile probe": { host: "core", role: "operator" },
  "payment profile enable": { host: "core", role: "operator" },
  "payment profile retire": { host: "core", role: "operator" },
  "payment settlements retry": { host: "core", role: "operator" },
  "payment refund settle": { host: "core", role: "operator" },
  "product list": { host: "core", role: "site" },
  "product show": { host: "core", role: "site" },
  "product release": { host: "core", role: "operator" },
  "product lock": { host: "core", role: "operator" },
  "product unlock": { host: "core", role: "operator" },
  "product withdraw": { host: "core", role: "operator" },
  "product deliverer release": { host: "core", role: "operator" },
  "billing source list": { host: "core", role: "operator" },
  "billing source allow": { host: "core", role: "operator" },
  "billing source deny": { host: "core", role: "operator" },
  "billing series list": { host: "core", role: "operator" },
  "billing series preview": { host: "core", role: "operator" },
  "billing series add": { host: "core", role: "operator" },
  "billing series edit": { host: "core", role: "operator" },
  "billing series close": { host: "core", role: "operator" },
  "billing documents list": { host: "core", role: "operator" },
  "billing documents retry": { host: "core", role: "operator" },
  "tax profile list": { host: "core", role: "operator" },
  "tax profile add": { host: "core", role: "operator" },
  "tax profile set": { host: "core", role: "operator" },
  "tax profile probe": { host: "core", role: "operator" },
  "tax profile enable": { host: "core", role: "operator" },
  "tax profile disable": { host: "core", role: "operator" },
  "tax profile retire": { host: "core", role: "operator" },
  "tax profile grant": { host: "core", role: "operator" },
  "tax profile revoke": { host: "core", role: "operator" },
  "tax registrations list": { host: "core", role: "operator" },
  "tax registrations add": { host: "core", role: "operator" },
  "tax registrations end": { host: "core", role: "operator" },
  "tax rates list": { host: "core", role: "operator" },
  "tax rates propose": { host: "core", role: "operator" },
  "tax rates changes": { host: "core", role: "operator" },
  "tax rates confirm": { host: "core", role: "operator" },
  "tax rates reject": { host: "core", role: "operator" },
  "tax rates import": { host: "core", role: "operator" },
  "tax sources list": { host: "core", role: "operator" },
  "tax sources add": { host: "core", role: "operator" },
  "tax sources remove": { host: "core", role: "operator" },
  "tax sources order": { host: "core", role: "operator" },
  "tax sources probe": { host: "core", role: "operator" },
  "tax sources sync": { host: "core", role: "operator" },
  "tax sources schedule": { host: "core", role: "operator" },
  "tax journal": { host: "core", role: "operator" },
  "tax report": { host: "core", role: "operator" },
  "entitlement source list": { host: "core", role: "operator" },
  "entitlement source allow": { host: "core", role: "operator" },
  "entitlement source deny": { host: "core", role: "operator" },
  "entitlement list": { host: "core", role: "site" },
  "entitlement grant": { host: "core", role: "site" },
  "entitlement revoke": { host: "core", role: "site" },
  "entitlement delivery": { host: "core", role: "site" },
  "entitlement group-rule list": { host: "core", role: "site" },
  "entitlement group-rule set": { host: "core", role: "site" },
  "entitlement group-rule remove": { host: "core", role: "site" },
  "secret init-key": { host: "core", role: "operator" },
  "secret set": { host: "core", role: "operator" },
  "secret check": { host: "core", role: "operator" },
  "secret list": { host: "core", role: "operator" },
  "secret del": { host: "core", role: "operator" },
  "secret export": { host: "core", role: "operator" },
  "secret rotate-key": { host: "core", role: "operator" },
  "secret reencrypt": { host: "core", role: "operator" },
  "secret drop-previous-keys": { host: "core", role: "operator" },
  "secret instance list": { host: "core", role: "operator" },
  "secret instance create": { host: "core", role: "operator" },
  "secret instance replace": { host: "core", role: "operator" },
  "secret instance withdraw": { host: "core", role: "operator" },
  "secret instance delete": { host: "core", role: "operator" },
  "secret instance grant": { host: "core", role: "operator" },
  "secret instance revoke": { host: "core", role: "operator" },
  "auth restore-preset": { host: "core", role: "site" },
  "auth import-secrets": { host: "core", role: "operator" },
  "auth provider add": { host: "core", role: "site" },
  "auth provider set": { host: "core", role: "site" },
  "operator list": { host: "core", role: "operator" },
  "operator add": { host: "core", role: "operator" },
  "operator passwd": { host: "core", role: "operator" },
  "operator enable": { host: "core", role: "operator" },
  "operator disable": { host: "core", role: "operator" },
  "operator del": { host: "core", role: "operator" },
  "media check": { host: "core", role: "operator" },
  "media import": { host: "core", role: "site" },
  "page list": { host: "core", role: "site" },
  "page reset": { host: "core", role: "site" },
  "translations usage": { host: "core", role: "operator" },
  "translations status": { host: "core", role: "site" },
  "translations export": { host: "core", role: "site" },
  "translations import": { host: "core", role: "site" },
  "maintain": { host: "core", role: "operator" },
  "licenses check": { host: "core", role: "site" },
  "instance list": { host: "core", role: "operator" },
  "instance drain": { host: "core", role: "operator" },
  "instance prune": { host: "core", role: "operator" },
};

/**
 * The usage of one command, as the whole usage text states it: its line(s) starting `phis <command>`
 * with the lines indented below them, then where it runs, whose it is and the flags it takes.
 */
export function renderPhisCommandHelp(command: string, usageText: string) {
  const lines = usageText.split("\n");
  const own: string[] = [];
  const pattern = new RegExp(`^(\\s*)phis ${command.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:\\s|$)`, "u");
  for (let index = 0; index < lines.length; index += 1) {
    const match = pattern.exec(lines[index]!);
    if (!match) continue;
    own.push(lines[index]!.trimEnd());
    const indent = match[1]!.length;
    for (let next = index + 1; next < lines.length; next += 1) {
      const line = lines[next]!;
      const lineIndent = line.length - line.trimStart().length;
      if (!line.trim() || lineIndent <= indent || line.trimStart().startsWith("phis ")) break;
      own.push(line.trimEnd());
      index = next;
    }
  }
  const placement = PHIS_COMMAND_HOSTS[command];
  const flags = Object.entries(PHIS_COMMAND_FLAGS[command] ?? {})
    .map(([name, kind]) => (kind === "boolean" ? `--${name}` : kind === "list" ? `--${name} <value>...` : `--${name} <value>`));
  return [
    ...(own.length > 0 ? own : [`  phis ${command}`]),
    "",
    placement ? `  Runs on the ${placement.host} host; ${placement.role === "site" ? "a Site's own command" : "the operator's command"}.` : "",
    `  Flags: ${flags.length > 0 ? flags.join(" ") : "none"}; and --json, --root, --help.`,
    "  Reference: docs/CLI.md.",
  ].filter((line, index, all) => line !== "" || all[index - 1] !== "").join("\n");
}

/**
 * The help of the commands that begin with these words (`phis auth provider --help`), each as it prints its
 * own; `null` where no command does.
 */
export function renderPhisGroupHelp(words: readonly string[], usageText: string) {
  const prefix = `${words.join(" ")} `;
  const commands = Object.keys(PHIS_COMMAND_FLAGS).filter((command) => command.startsWith(prefix));
  return commands.length > 0 ? commands.map((command) => renderPhisCommandHelp(command, usageText)).join("\n\n") : null;
}

/** The commands by host, as docs/CLI.md lists them under "Commands by host". */
export function renderPhisCommandsByHost() {
  const hosts: PhisCommandHost[] = ["core", "edge"];
  return hosts.map((host) => {
    const commands = Object.entries(PHIS_COMMAND_HOSTS).filter(([, entry]) => entry.host === host);
    return [
      `**${host}** (${commands.length}):`,
      commands.map(([command, entry]) => `\`${command}\`${entry.role === "site" ? " (site)" : ""}`).join(", "),
    ].join(" ");
  }).join("\n\n");
}
