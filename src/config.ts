import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ID = "gitea";

export type RepoRule = "pr-only" | "direct-push";

/** What the shell guard does with exec/read calls that reach Gitea outside the plugin. */
export type ShellGuardMode = "off" | "ask" | "block";
export const SHELL_GUARD_MODES: readonly ShellGuardMode[] = ["off", "ask", "block"];

/** Whether the agent is nudged to offer a PR for Gitea work it hasn't put in one. */
export type OfferMode = "ask" | "off";
export const OFFER_MODES: readonly OfferMode[] = ["ask", "off"];

/** What automated runs (cron, heartbeat) may do: open PRs without asking, or nothing that writes. */
export type AutomationMode = "pr" | "off";
export const AUTOMATION_MODES: readonly AutomationMode[] = ["pr", "off"];

/** Where an entry goes when a changelog file exists: under the header (newest first) or at the end. */
export type DocsOrder = "newest-first" | "oldest-first";
export const DOCS_ORDERS: readonly DocsOrder[] = ["newest-first", "oldest-first"];

/** "warn": note once per session when the server is newer than the plugin was tested with. "off": say nothing. */
export type VersionCheckMode = "warn" | "off";
export const VERSION_CHECK_MODES: readonly VersionCheckMode[] = ["warn", "off"];

/** A docs route kept in plugin config, for owners who don't want routing in their repos. */
export interface DocsRoute {
  /** "owner/repo" that holds the write-ups. */
  repo: string;
  /** Names of the things this repo covers. * and ? are wildcards, e.g. "web-*" or "*.lab.example". */
  covers: string[];
  /** Changelog path inside the repo. {thing} is replaced by the thing's name. Default {thing}/changelog.md */
  path?: string;
}

/** Extra rules for telling a system change from a look. Each entry is a regular expression on the command. */
export interface ChangeSignals {
  change: string[];
  look: string[];
}

/** Per agent, per day, for automated runs. */
export interface DailyCaps {
  prs: number;
  issues: number;
  comments: number;
}

/** Per-call limits for gitea_copy_in. */
export interface CopyLimits {
  /** Most files one gitea_copy_in may copy. */
  files: number;
  /** Largest single file, in bytes. */
  fileBytes: number;
  /** Largest total size of one gitea_copy_in, in bytes. */
  totalBytes: number;
}

/** Settings saved by `openclaw gitea setup` under plugins.entries.gitea.config. No secrets here. */
export interface GiteaConfig {
  /** Gitea web/API base, e.g. https://git.example.com */
  baseUrl: string;
  /** The user or organization whose repos are used by default. */
  owner: string;
  /** File holding the API token: either the bare token, or an env file with GITEA_TOKEN=... */
  tokenFile: string;
  /** Git remote URL pattern. Placeholders: {sshUser} {sshHost} {sshPort} {owner} {repo} */
  remoteTemplate: string;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  /** Private key for git over SSH. Empty = ssh defaults. */
  sshKeyFile: string;
  authorName: string;
  authorEmail: string;
  /** Every branch the agent creates starts with this. */
  branchPrefix: string;
  /** Where repos are cloned. */
  workdir: string;
  /** Per-repo rule, keyed by lowercase "owner/repo". Missing = pr-only. */
  repoRules: Record<string, RepoRule>;
  /**
   * Shell guard: "block" refuses shell commands that push with git, call the Gitea
   * server, run tea, or touch the token or SSH key; "ask" asks the owner first; "off" does nothing.
   */
  shellGuard: ShellGuardMode;
  /** Extra text that marks a shell command as Gitea access, e.g. the name of a wrapper script. */
  guardPatterns: string[];
  /** Extra host names or addresses that also mean "the Gitea server" (a proxy, another name). */
  guardExtraHosts: string[];
  /** "ask": remind the agent to offer a PR for Gitea work that isn't in one yet. */
  offerPrs: OfferMode;
  /** Repos ("owner/repo", lowercase) never offered, e.g. an agent workspace that a backup job pushes. */
  offerSkipRepos: string[];
  /** "pr": automated runs open PRs without asking, within limits. "off": they can't change Gitea. */
  automation: AutomationMode;
  dailyCaps: DailyCaps;
  /** How long an approval request waits for the owner. */
  approvalTimeoutMs: number;
  /**
   * Folders any agent may copy files from with gitea_copy_in, on top of the
   * calling agent's own workspace and local clones of this server's repos.
   * A deliberate hand-off spot, e.g. ~/agent-handoff. Default: none.
   */
  copyShared: string[];
  /** Per-call limits for gitea_copy_in. */
  copyLimits: CopyLimits;
  /** "ask": keep a short rule in every prompt and remind the agent to write up system changes. "off": neither. */
  docsOffer: OfferMode;
  /** "owner/repo" used when no route matches. Empty = ask the owner each time. */
  defaultDocsRepo: string;
  /** Routes kept in plugin config. Repos can also carry their own in AGENTS.md ("## Agent docs"). */
  docsRoutes: DocsRoute[];
  /** Repos outside the owner's account whose AGENTS.md routes count ("owner/repo" or "owner/*"). */
  docsTrust: string[];
  /** Changelog path in the default docs repo. {thing} is replaced by the thing's name. */
  docsPath: string;
  docsOrder: DocsOrder;
  /** Owner-specific rules on top of the built-in ones. */
  changeSignals: ChangeSignals;
  /** "warn" (default): one note per session when the Gitea server is newer than tested. "off": none. */
  giteaVersionCheck: VersionCheckMode;
}

export const DEFAULT_REMOTE_TEMPLATE = "ssh://{sshUser}@{sshHost}:{sshPort}/{owner}/{repo}.git";

export function expandHome(p: string): string {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function defaults(): GiteaConfig {
  return {
    baseUrl: "",
    owner: "",
    tokenFile: "~/.config/openclaw-gitea/token",
    remoteTemplate: DEFAULT_REMOTE_TEMPLATE,
    sshHost: "",
    sshPort: 22,
    sshUser: "git",
    sshKeyFile: "",
    authorName: "OpenClaw",
    authorEmail: "",
    branchPrefix: "openclaw/",
    workdir: "~/.openclaw/gitea-work",
    repoRules: {},
    shellGuard: "block",
    guardPatterns: [],
    guardExtraHosts: [],
    offerPrs: "ask",
    offerSkipRepos: [],
    automation: "pr",
    dailyCaps: { prs: 5, issues: 10, comments: 30 },
    approvalTimeoutMs: 10 * 60_000,
    copyShared: [],
    copyLimits: { files: 100, fileBytes: 1_000_000, totalBytes: 20_000_000 },
    docsOffer: "ask",
    defaultDocsRepo: "",
    docsRoutes: [],
    docsTrust: [],
    docsPath: "{thing}/changelog.md",
    docsOrder: "newest-first",
    changeSignals: { change: [], look: [] },
    giteaVersionCheck: "warn",
  };
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((p): p is string => typeof p === "string" && p.trim() !== "").map((p) => p.trim()) : [];
}

function cap(v: unknown, def: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : def;
}

function posInt(v: unknown, def: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
}

export class NotConfiguredError extends Error {
  constructor(missing: string[]) {
    super(
      `The Gitea plugin is not set up (missing: ${missing.join(", ")}). ` +
        `Ask the owner to run "openclaw gitea setup" in a terminal on the gateway host.`,
    );
  }
}

/** Merge raw plugin config over defaults and check the required fields. */
export function parseConfig(raw: unknown): GiteaConfig {
  const d = defaults();
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<GiteaConfig>;
  const cfg: GiteaConfig = {
    ...d,
    ...r,
    sshPort: Number(r.sshPort ?? d.sshPort) || 22,
    repoRules: { ...(r.repoRules ?? {}) },
    shellGuard: SHELL_GUARD_MODES.includes(r.shellGuard as ShellGuardMode) ? (r.shellGuard as ShellGuardMode) : d.shellGuard,
    guardPatterns: strings(r.guardPatterns),
    guardExtraHosts: strings(r.guardExtraHosts).map((h) => h.toLowerCase()),
    offerPrs: OFFER_MODES.includes(r.offerPrs as OfferMode) ? (r.offerPrs as OfferMode) : d.offerPrs,
    offerSkipRepos: strings(r.offerSkipRepos).map((x) => x.toLowerCase()),
    automation: AUTOMATION_MODES.includes(r.automation as AutomationMode) ? (r.automation as AutomationMode) : d.automation,
    dailyCaps: {
      prs: cap(r.dailyCaps?.prs, d.dailyCaps.prs),
      issues: cap(r.dailyCaps?.issues, d.dailyCaps.issues),
      comments: cap(r.dailyCaps?.comments, d.dailyCaps.comments),
    },
    approvalTimeoutMs: Math.min(Math.max(Number(r.approvalTimeoutMs) || d.approvalTimeoutMs, 30_000), 60 * 60_000),
    copyShared: strings(r.copyShared).map((f) => f.trim()).filter(Boolean),
    copyLimits: {
      files: posInt(r.copyLimits?.files, d.copyLimits.files),
      fileBytes: posInt(r.copyLimits?.fileBytes, d.copyLimits.fileBytes),
      totalBytes: posInt(r.copyLimits?.totalBytes, d.copyLimits.totalBytes),
    },
    docsOffer: OFFER_MODES.includes(r.docsOffer as OfferMode) ? (r.docsOffer as OfferMode) : d.docsOffer,
    defaultDocsRepo: typeof r.defaultDocsRepo === "string" ? r.defaultDocsRepo.trim() : "",
    docsRoutes: (Array.isArray(r.docsRoutes) ? r.docsRoutes : [])
      .filter((x): x is DocsRoute => !!x && typeof x === "object" && typeof (x as DocsRoute).repo === "string")
      .map((x) => ({ repo: x.repo.trim(), covers: strings(x.covers), ...(typeof x.path === "string" && x.path.trim() ? { path: x.path.trim() } : {}) })),
    docsTrust: strings(r.docsTrust),
    docsPath: typeof r.docsPath === "string" && r.docsPath.trim() ? r.docsPath.trim() : d.docsPath,
    docsOrder: DOCS_ORDERS.includes(r.docsOrder as DocsOrder) ? (r.docsOrder as DocsOrder) : d.docsOrder,
    changeSignals: { change: strings(r.changeSignals?.change), look: strings(r.changeSignals?.look) },
    giteaVersionCheck: VERSION_CHECK_MODES.includes(r.giteaVersionCheck as VersionCheckMode)
      ? (r.giteaVersionCheck as VersionCheckMode)
      : d.giteaVersionCheck,
  };
  cfg.baseUrl = (cfg.baseUrl || "").replace(/\/+$/, "");
  if (cfg.branchPrefix && !cfg.branchPrefix.endsWith("/")) cfg.branchPrefix += "/";
  const missing: string[] = [];
  for (const k of ["baseUrl", "owner", "tokenFile", "authorName", "authorEmail"] as const) {
    if (!cfg[k]) missing.push(k);
  }
  if (cfg.remoteTemplate.includes("{sshHost}") && !cfg.sshHost) missing.push("sshHost");
  if (missing.length) throw new NotConfiguredError(missing);
  return cfg;
}

/** Normalize "repo" or "owner/repo" to "owner/repo". */
export function fullName(cfg: GiteaConfig, repo: string): string {
  const r = (repo || "").trim().replace(/\.git$/, "");
  const full = r.includes("/") ? r : `${cfg.owner}/${r}`;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(full) || full.includes("..")) {
    throw new Error(`"${repo}" is not a repo name. Use "name" or "owner/name", e.g. ${cfg.owner}/notes`);
  }
  return full;
}

export function ruleFor(cfg: GiteaConfig, full: string): RepoRule {
  return cfg.repoRules[full.toLowerCase()] === "direct-push" ? "direct-push" : "pr-only";
}

export function remoteUrl(cfg: GiteaConfig, full: string): string {
  const [owner, repo] = full.split("/");
  return cfg.remoteTemplate
    .replaceAll("{sshUser}", cfg.sshUser)
    .replaceAll("{sshHost}", cfg.sshHost)
    .replaceAll("{sshPort}", String(cfg.sshPort))
    .replaceAll("{owner}", owner)
    .replaceAll("{repo}", repo);
}

export function checkoutDir(cfg: GiteaConfig, full: string): string {
  const [owner, repo] = full.split("/");
  return path.join(expandHome(cfg.workdir), owner, repo);
}

/**
 * Read the token at call time. Accepts a bare token file or an env-style file
 * with a GITEA_TOKEN= line. The value is never logged or returned to the model.
 */
export function readToken(cfg: GiteaConfig): string {
  const file = expandHome(cfg.tokenFile);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error(`Can't read the token file (${cfg.tokenFile}). Rerun "openclaw gitea setup".`);
  }
  text = text.replace(/\r/g, "");
  const m = text.match(/^\s*(?:export\s+)?GITEA_TOKEN\s*=\s*["']?([^"'\s]+)["']?\s*$/m);
  const token = m ? m[1] : text.trim().split("\n")[0].trim();
  if (!token || /\s/.test(token)) {
    throw new Error(`The token file (${cfg.tokenFile}) has no usable token. Rerun "openclaw gitea setup".`);
  }
  return token;
}

/** The plugin's own version, from its package.json. */
export function pluginVersion(): string {
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4; i++) {
      const p = path.join(dir, "package.json");
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8")).version ?? "unknown";
      dir = path.dirname(dir);
    }
  } catch {
    /* ignore */
  }
  return "unknown";
}

/** Mode bits of the token file, or null if it can't be read. */
export function tokenFileMode(cfg: GiteaConfig): number | null {
  try {
    return fs.statSync(expandHome(cfg.tokenFile)).mode & 0o777;
  } catch {
    return null;
  }
}
