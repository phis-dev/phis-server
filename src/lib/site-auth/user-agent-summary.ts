/**
 * The browser and the operating system a User-Agent names, in the words a person recognises their device
 * by -- "Firefox", "macOS" -- or `null` for what it does not name recognisably.
 *
 * Read for the session list only, where it is a label beside the raw string and nothing decides on it.
 * The order of the checks is the point: every Chromium browser also says "Chrome" and "Safari", and
 * every iPhone browser says "Mac OS X", so the more particular names are asked first.
 */
export function summarizeUserAgent(userAgent: string | null | undefined) {
  const ua = userAgent ?? "";
  return { browser: readBrowser(ua), os: readOperatingSystem(ua) };
}

const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bEdg(?:e|A|iOS)?\//u, "Edge"],
  [/\b(?:OPR|Opera)\//u, "Opera"],
  [/\bSamsungBrowser\//u, "Samsung Internet"],
  [/\bVivaldi\//u, "Vivaldi"],
  [/\bYaBrowser\//u, "Yandex Browser"],
  [/\b(?:Firefox|FxiOS)\//u, "Firefox"],
  [/\b(?:Chrome|CriOS|Chromium)\//u, "Chrome"],
  [/\bVersion\/[\d.]+.*\bSafari\//u, "Safari"],
];

const OPERATING_SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\biPad\b/u, "iPadOS"],
  [/\b(?:iPhone|iPod)\b/u, "iOS"],
  [/\bAndroid\b/u, "Android"],
  [/\bCrOS\b/u, "ChromeOS"],
  [/\bWindows\b/u, "Windows"],
  [/\b(?:Macintosh|Mac OS X)\b/u, "macOS"],
  [/\bLinux\b/u, "Linux"],
];

function readBrowser(ua: string) {
  return BROWSERS.find(([pattern]) => pattern.test(ua))?.[1] ?? null;
}

/** The operating system a User-Agent names, as `summarizeUserAgent` words it, or null. */
export function readUserAgentOperatingSystem(userAgent: string | null | undefined) {
  return readOperatingSystem(userAgent ?? "");
}

function readOperatingSystem(ua: string) {
  return OPERATING_SYSTEMS.find(([pattern]) => pattern.test(ua))?.[1] ?? null;
}
