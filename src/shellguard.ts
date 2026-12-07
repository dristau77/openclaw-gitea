import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import { type GiteaConfig, expandHome } from "./config.js";

/**
 * Shell guard. The gitea_* tools are the only sanctioned way to change Gitea. An agent
 * that also has a shell can skip them (plain git push, curl with the token, tea), and
 * with it every rule this plugin enforces. The guard looks at the agent's shell and
 * file calls before they run and stops the ones that reach Gitea some other way.
 *
 * It is a guardrail, not a security boundary: a determined model can hide a command
 * from a text check (for example a script written first and run later). Server-side
 * branch protection and a token the agent can't read are the real boundaries.
 */

/** Core tools that run shell commands or feed input to running ones. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["exec", "process", "bash", "shell"]);
/** Core tools that take a file path. Only their path arguments are checked. */
export const FILE_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit", "apply_patch"]);

export interface GuardFinding {
  rule: "secret" | "host" | "tea" | "pattern" | "push";
  /** Finishes the sentence "this command ...". */
  detail: string;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Host names and addresses that mean "the Gitea server": the URL's host, the SSH host and
 * any extra hosts from setup. Names are not resolved to addresses on purpose: behind a
 * reverse proxy the name's address is shared by every site on that proxy, and a request
 * to the bare address doesn't reach Gitea anyway. The address that does bypass a proxy
 * (Gitea's own host) belongs in guardExtraHosts, unless it is already the SSH host.
 */
export function guardHosts(cfg: GiteaConfig): string[] {
  return [...new Set([hostOf(cfg.baseUrl), (cfg.sshHost || "").toLowerCase(), ...(cfg.guardExtraHosts ?? [])].filter(Boolean))];
}

/** Text that points at the token file, the SSH key or tea's saved login. */
export function secretMarkers(cfg: GiteaConfig): string[] {
  const out = new Set<string>();
  const home = os.homedir();
  const add = (p: string) => {
    if (!p) return;
    const abs = expandHome(p);
    out.add(abs);
    if (abs.startsWith(home + "/")) {
      const rel = abs.slice(home.length + 1);
      out.add(`~/${rel}`);
      out.add(`$HOME/${rel}`);
      out.add(`\${HOME}/${rel}`);
    }
    const parts = abs.split(/[\\/]/).filter(Boolean);
    if (parts.length >= 2) out.add(parts.slice(-2).join("/"));
    const base = parts[parts.length - 1] ?? "";
    if (/gitea/i.test(base)) out.add(base);
  };
  add(cfg.tokenFile);
  add(cfg.sshKeyFile);
  out.add(".config/tea/");
  out.add("tea/config.yml");
  return [...out];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionsHost(text: string, host: string): boolean {
  return new RegExp(`(^|[^a-z0-9.-])${escapeRe(host)}($|[^a-z0-9-])`, "i").test(text);
}

/** Every string inside a tool's parameters, depth-limited. */
export function paramStrings(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6 || out.length > 500) return out;
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) paramStrings(x, out, depth + 1);
  else if (v && typeof v === "object") for (const x of Object.values(v)) paramStrings(x, out, depth + 1);
  return out;
}

const PUSH_RE = /\bgit\b[^\n;&|]*?\spush\b/;
const TEA_RE = /(^|[\s;&|(`'"])tea(\s|$)/m;
const REMOTE_HOST_RE = /(?:https?:\/\/|ssh:\/\/(?:[^@\s/]+@)?|git@)([a-z0-9.-]+)/gi;

/**
 * The checks that need no I/O. Returns the first finding, or null.
 * `git push` is left to {@link inspectCall}, which can look at the repo's remotes.
 */
export function inspectText(text: string, cfg: GiteaConfig): GuardFinding | null {
  const low = text.toLowerCase();
  for (const m of secretMarkers(cfg)) {
    if (low.includes(m.toLowerCase())) return { rule: "secret", detail: `touches the Gitea token, SSH key or tea login (${m})` };
  }
  if (/\bGITEA_TOKEN\b/i.test(text)) return { rule: "secret", detail: "uses GITEA_TOKEN" };
  for (const h of guardHosts(cfg)) {
    if (mentionsHost(text, h)) return { rule: "host", detail: `talks to the Gitea server (${h}) directly` };
  }
  if (TEA_RE.test(text)) return { rule: "tea", detail: "runs the tea CLI" };
  for (const p of cfg.guardPatterns) {
    if (low.includes(p.toLowerCase())) return { rule: "pattern", detail: `runs ${p}, which reaches Gitea` };
  }
  return null;
}

function unquote(s: string): string {
  return s.replace(/^["']|["']$/g, "");
}

function remotesOf(dir: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, "remote", "-v"], { timeout: 3000 }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

/**
 * Whether a `git push` in this call could reach Gitea. True unless the command names
 * only other hosts, or every repo it runs in has no remote on the Gitea server.
 */
export async function pushMayReachGitea(text: string, params: Record<string, unknown>, cfg: GiteaConfig): Promise<boolean> {
  const hosts = guardHosts(cfg);
  const named = [...text.matchAll(REMOTE_HOST_RE)].map((m) => m[1].toLowerCase());
  if (named.length) return named.some((h) => hosts.includes(h));

  const dirs = new Set<string>();
  for (const key of ["workdir", "cwd"]) {
    if (typeof params[key] === "string" && params[key]) dirs.add(String(params[key]));
  }
  for (const m of text.matchAll(/\bgit\s+-C\s+(\S+)/g)) dirs.add(unquote(m[1]));
  for (const m of text.matchAll(/(?:^|[;&|(]\s*)cd\s+(\S+)/gm)) dirs.add(unquote(m[1]));
  const resolved: string[] = [];
  for (const d of dirs) {
    const abs = expandHome(d);
    if (abs.startsWith("/") && fs.existsSync(abs)) resolved.push(abs);
  }
  if (!resolved.length) return true; // can't tell where it pushes
  for (const d of resolved) {
    const remotes = await remotesOf(d);
    if (remotes === null) return true;
    if (hosts.some((h) => mentionsHost(remotes, h))) return true;
  }
  return false;
}

/** Path-like arguments of a file tool. */
function filePaths(params: Record<string, unknown>, derived?: unknown): string[] {
  const out: string[] = [];
  for (const key of ["path", "file_path", "filePath", "file", "paths"]) paramStrings(params[key], out);
  paramStrings(derived, out);
  return out;
}

/** Inspect one tool call. Returns a finding when the guard should step in. */
export async function inspectCall(
  toolName: string,
  params: Record<string, unknown>,
  cfg: GiteaConfig,
  derivedPaths?: unknown,
): Promise<GuardFinding | null> {
  if (cfg.shellGuard === "off") return null;
  if (FILE_TOOLS.has(toolName)) {
    const text = filePaths(params, derivedPaths).join("\n").toLowerCase();
    if (!text) return null;
    for (const m of secretMarkers(cfg)) {
      if (text.includes(m.toLowerCase())) return { rule: "secret", detail: `touches the Gitea token, SSH key or tea login (${m})` };
    }
    return null;
  }
  if (!SHELL_TOOLS.has(toolName)) return null;
  const text = paramStrings(params).join("\n");
  if (!text) return null;
  const hit = inspectText(text, cfg);
  if (hit) return hit;
  if (PUSH_RE.test(text) && (await pushMayReachGitea(text, params, cfg))) {
    return { rule: "push", detail: "runs git push, which may reach Gitea" };
  }
  return null;
}

export function blockReason(f: GuardFinding): string {
  return (
    `Blocked by the gitea plugin's shell guard: this command ${f.detail}. ` +
    "Use the gitea_* tools for Gitea work; they handle the token, branches and approvals. " +
    "If they can't do what is needed, tell the owner instead of working around it."
  );
}

/** Text for an approval request, with the token removed if the command contains it. */
export function approvalText(f: GuardFinding, toolName: string, params: Record<string, unknown>, token: string): string {
  let cmd = paramStrings(params).join(" ").replace(/\s+/g, " ").trim();
  if (token) cmd = cmd.split(token).join("<token>");
  if (cmd.length > 400) cmd = cmd.slice(0, 400) + "...";
  return `The agent wants to run a ${toolName} call that ${f.detail}, outside the gitea plugin's rules: ${cmd}`;
}
