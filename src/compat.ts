/**
 * Which Gitea versions this plugin was tested with, and how a server compares.
 *
 * There is no lower bound: older servers are allowed and may lack a few
 * features (the tools say so when an endpoint is missing). A server newer than
 * `TESTED_GITEA.max` still works; the plugin only notes it (warn only).
 */
export const TESTED_GITEA = {
  /** Newest Gitea release this plugin version was tested against. */
  max: "28.4.0",
  /** Releases it was run against, for the README and doctor. */
  tested: ["1.21.11", "28.4.0"],
} as const;

export type GiteaVersionStatus = "tested" | "newer" | "unknown";

/**
 * Read a Gitea version string into [major, minor, patch], or null.
 * Accepts "1.21.11", "v1.21.11", "1.21.11+dev-12-gabc", "1.22.0-rc1", "28.4.0",
 * and Forgejo's "7.0.0+gitea-1.21.11", which is compared by its gitea- part.
 */
export function parseGiteaVersion(s: unknown): [number, number, number] | null {
  if (typeof s !== "string") return null;
  const text = s.trim();
  const forgejo = text.match(/\+gitea-v?(\d+)\.(\d+)(?:\.(\d+))?/i);
  const m = forgejo ?? text.match(/^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+.].*)?$/);
  if (!m) return null;
  const parts = [m[1], m[2], m[3] ?? "0"].map((x) => Number(x));
  if (parts.some((n) => !Number.isSafeInteger(n))) return null;
  return parts as [number, number, number];
}

/** -1, 0 or 1, comparing the numeric parts; null when either can't be read. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const x = parseGiteaVersion(a);
  const y = parseGiteaVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

/** True when the server is at least `min` (false when unknown). */
export function atLeast(version: string, min: string): boolean {
  const c = compareVersions(version, min);
  return c !== null && c >= 0;
}

export function giteaStatus(version: string): GiteaVersionStatus {
  const c = compareVersions(version, TESTED_GITEA.max);
  if (c === null) return "unknown";
  return c > 0 ? "newer" : "tested";
}

/** One line for setup, doctor and gitea_status. */
export function versionLine(version: string): { level: "OK" | "WARN"; text: string } {
  const st = giteaStatus(version);
  const v = String(version).replace(/[^\w.+-]/g, "").slice(0, 40) || "(empty)";
  if (st === "tested") return { level: "OK", text: `Gitea ${v} (tested; this plugin is tested with Gitea up to ${TESTED_GITEA.max})` };
  if (st === "newer") {
    return { level: "WARN", text: `Gitea ${v} is newer than this plugin was tested with (up to ${TESTED_GITEA.max}); the tools keep working, but check for a plugin update` };
  }
  return { level: "WARN", text: `Gitea version "${v}" can't be read; this plugin is tested with Gitea up to ${TESTED_GITEA.max}` };
}

/** The one-line note added to the first tool result of a session on a newer server. */
export function newerNote(version: string): string {
  const v = String(version).replace(/[^\w.+-]/g, "").slice(0, 40);
  return `Note: Gitea ${v} is newer than this plugin was tested with (up to ${TESTED_GITEA.max}). The tools still work; if one fails oddly, tell the owner a plugin update may be needed.`;
}

const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; version: string }>();

/** The server's version, read at most once per 10 minutes per server. "" when unreachable. */
export async function cachedVersion(baseUrl: string, read: () => Promise<string>, now = Date.now()): Promise<string> {
  const hit = cache.get(baseUrl);
  if (hit && now - hit.at < CACHE_MS) return hit.version;
  let version = "";
  try {
    version = await read();
  } catch {
    /* unreachable: try again next time */
    return hit?.version ?? "";
  }
  cache.set(baseUrl, { at: now, version });
  return version;
}

/** For tests. */
export function clearVersionCache(): void {
  cache.clear();
}

/**
 * Sessions that already got the "newer server" note. Bounded, oldest dropped first.
 */
export class NoticeOnce {
  private seen = new Set<string>();
  constructor(private max = 500) {}
  /** True the first time a session key is seen. Empty keys are never noted (no session to tie it to). */
  first(key: string): boolean {
    if (!key || this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > this.max) this.seen.delete(this.seen.values().next().value as string);
    return true;
  }
}

// ---------------------------------------------------------------- token scopes

/** Scopes the plugin needs, and what each enables. */
export const NEEDED_SCOPES: Array<{ scope: string; for: string; required: boolean }> = [
  { scope: "write:repository", for: "read repos, push, open and edit PRs", required: true },
  { scope: "write:issue", for: "comments, issues, and the notes gitea_update_pr leaves on a PR", required: false },
];

/** Scopes that give far more than this plugin ever uses. */
const TOO_BROAD = /^(all|sudo|write:admin|read:admin)$/i;

export interface ScopeReport {
  lines: Array<{ level: "OK" | "WARN"; text: string }>;
}

/** Turn the scopes from GET /token into doctor lines. */
export function scopeReport(scopes: unknown): ScopeReport {
  const list = Array.isArray(scopes) ? scopes.map((s) => String(s).trim().toLowerCase()).filter(Boolean) : [];
  const has = (want: string): boolean => {
    if (list.includes("all")) return true;
    const [, area] = want.split(":");
    // write:X implies read:X; nothing implies write.
    return list.includes(want) || (want.startsWith("read:") && list.includes(`write:${area}`));
  };
  const lines: ScopeReport["lines"] = [];
  const shown = list.map((s) => s.replace(/[^\w:-]/g, "")).join(", ") || "(none)";
  const broad = list.filter((s) => TOO_BROAD.test(s));
  const missing = NEEDED_SCOPES.filter((n) => !has(n.scope));
  if (!missing.length && !broad.length) lines.push({ level: "OK", text: `token scopes: ${shown}` });
  for (const m of missing) {
    lines.push({
      level: "WARN",
      text: `token lacks ${m.scope}${m.required ? "" : " (optional)"}: needed for ${m.for}`,
    });
  }
  if (broad.length) {
    lines.push({
      level: "WARN",
      text: `token has broad scope(s) ${broad.join(", ")}; this plugin needs only write:repository and write:issue (plus write:user to create repos). Consider a narrower token`,
    });
  }
  if (list.includes("public-only")) {
    lines.push({ level: "WARN", text: "token is public-only: private repos are invisible to the plugin" });
  }
  if (missing.length || broad.length) lines.unshift({ level: "OK", text: `token scopes: ${shown}` });
  return { lines };
}
