import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type GiteaConfig, expandHome } from "./config.js";
import { guardHosts } from "./shellguard.js";

/**
 * Checks on the rest of the OpenClaw config: whether agents can see the gitea_* tools,
 * whether approval requests have anywhere to go, and which workspace scripts reach Gitea.
 * Pure functions over the config object, so setup and doctor share them.
 */

export interface ConfigChange {
  path: string[];
  value: unknown;
  /** One line for the setup summary. */
  note: string;
}

export interface ToolScope {
  /** Config path of the tools policy, e.g. ["agents","entries","orchestrator","tools"]. */
  path: string[];
  /** "all agents" or "agent orchestrator". */
  label: string;
  status: "ok" | "hidden" | "profile" | "denied";
  /** For hidden/profile: tool names to add. For denied: the deny entries that remove them. */
  names: string[];
}

const WILDCARDS = ["*", "group:plugins"];

function list(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function checkPolicy(t: any, toolNames: readonly string[], pluginId: string): Pick<ToolScope, "status" | "names"> {
  const deny = list(t?.deny);
  const denied = deny.filter((d) => WILDCARDS.includes(d) || d === pluginId || toolNames.includes(d));
  if (denied.length) return { status: "denied", names: denied };
  const allow = list(t?.allow);
  const also = list(t?.alsoAllow);
  const covers = (l: string[]) => l.some((a) => WILDCARDS.includes(a) || a === pluginId);
  if (allow.length) {
    if (covers(allow) || covers(also)) return { status: "ok", names: [] };
    const missing = toolNames.filter((n) => !allow.includes(n) && !also.includes(n));
    return missing.length ? { status: "hidden", names: missing } : { status: "ok", names: [] };
  }
  const profile = typeof t?.profile === "string" ? t.profile : "";
  if (profile && profile !== "full" && !covers(also)) {
    const missing = toolNames.filter((n) => !also.includes(n));
    if (missing.length) return { status: "profile", names: missing };
  }
  return { status: "ok", names: [] };
}

/** Every tools policy in the config (global and per agent) and whether it shows the plugin's tools. */
export function toolScopes(full: any, toolNames: readonly string[], pluginId: string): ToolScope[] {
  const out: ToolScope[] = [];
  if (full?.tools && typeof full.tools === "object") {
    out.push({ path: ["tools"], label: "all agents", ...checkPolicy(full.tools, toolNames, pluginId) });
  }
  const entries = full?.agents?.entries;
  const seen = new Set<string>();
  if (entries && typeof entries === "object" && !Array.isArray(entries)) {
    for (const [id, a] of Object.entries<any>(entries)) {
      seen.add(id);
      if (a?.tools && typeof a.tools === "object") {
        out.push({ path: ["agents", "entries", id, "tools"], label: `agent ${id}`, ...checkPolicy(a.tools, toolNames, pluginId) });
      }
    }
  }
  // Older configs list agents in an array; a resolved config may carry both forms.
  const arr = full?.agents?.list;
  if (Array.isArray(arr)) {
    arr.forEach((a: any, i: number) => {
      if (typeof a?.id === "string" && seen.has(a.id)) return;
      if (a?.tools && typeof a.tools === "object") {
        out.push({ path: ["agents", "list", String(i), "tools"], label: `agent ${a.id ?? i}`, ...checkPolicy(a.tools, toolNames, pluginId) });
      }
    });
  }
  return out;
}

function getAt(obj: any, p: string[]): any {
  return p.reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/** The config change that makes a hidden/profile scope show the tools, or null. */
export function scopeFix(full: any, s: ToolScope): ConfigChange | null {
  if (s.status === "hidden") {
    const p = [...s.path, "allow"];
    return { path: p, value: [...list(getAt(full, p)), ...s.names], note: `${s.label}: add ${s.names.length} gitea tool(s) to ${p.join(".")}` };
  }
  if (s.status === "profile") {
    const p = [...s.path, "alsoAllow"];
    return { path: p, value: [...list(getAt(full, p)), ...s.names], note: `${s.label}: add ${s.names.length} gitea tool(s) to ${p.join(".")}` };
  }
  return null;
}

/** Where plugin approval requests can be answered from chat. Empty = nowhere but the Control UI. */
export function approvalRoutes(full: any): string[] {
  const via: string[] = [];
  const p = full?.approvals?.plugin;
  if (p?.enabled === true && ((Array.isArray(p.targets) && p.targets.length > 0) || p.mode === "session")) {
    via.push("approvals.plugin");
  }
  const channels = full?.channels;
  if (channels && typeof channels === "object") {
    for (const [name, ch] of Object.entries<any>(channels)) {
      if (!ch || ch.enabled === false) continue;
      const ea = ch.execApprovals;
      if (ea && ea.enabled !== false && list(ea.approvers).length) via.push(`${name} approvers`);
    }
  }
  if (list(full?.commands?.ownerAllowFrom).length) via.push("owner list (commands.ownerAllowFrom)");
  return via;
}

/** Chat channels that are switched on. */
export function enabledChannels(full: any): string[] {
  const channels = full?.channels;
  if (!channels || typeof channels !== "object") return [];
  return Object.entries<any>(channels)
    .filter(([, ch]) => ch && typeof ch === "object" && ch.enabled !== false)
    .map(([name]) => name);
}

/** Agent workspace folders named in the config. */
export function workspaceDirs(full: any): string[] {
  const out = new Set<string>();
  const add = (w: unknown) => {
    if (typeof w === "string" && w) out.add(expandHome(w));
  };
  add(full?.agents?.defaults?.workspace);
  const entries = full?.agents?.entries;
  if (entries && typeof entries === "object" && !Array.isArray(entries)) for (const a of Object.values<any>(entries)) add(a?.workspace);
  if (Array.isArray(full?.agents?.list)) for (const a of full.agents.list) add(a?.workspace);
  return [...out];
}

const SCRIPT_EXT = /\.(sh|bash|py|js|mjs|cjs|ts|rb|pl)$/i;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist"]);

export interface ScriptHit {
  file: string;
  /** The text to add to guardPatterns (the file name). */
  pattern: string;
}

/**
 * Scripts under a workspace's skills/, bin/ and scripts/ folders that name the Gitea
 * server or the token file. An agent can run them to reach Gitea without the plugin.
 */
export function findGiteaScripts(dirs: string[], cfg: GiteaConfig, maxFiles = 5000): ScriptHit[] {
  const needles = [...guardHosts(cfg), expandHome(cfg.tokenFile)].filter(Boolean).map((n) => n.toLowerCase());
  if (!needles.length) return [];
  const hits: ScriptHit[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 5 || seen > maxFiles) return;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const p = path.join(dir, it.name);
      if (it.isDirectory()) {
        if (!SKIP_DIRS.has(it.name)) walk(p, depth + 1);
        continue;
      }
      if (!it.isFile()) continue;
      seen++;
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (st.size > 256 * 1024) continue;
      if (!SCRIPT_EXT.test(it.name) && (st.mode & 0o111) === 0) continue;
      let text: string;
      try {
        text = fs.readFileSync(p, "utf8").toLowerCase();
      } catch {
        continue;
      }
      if (needles.some((n) => text.includes(n))) hits.push({ file: p, pattern: it.name });
    }
  };
  for (const root of dirs) for (const sub of ["skills", "bin", "scripts"]) walk(path.join(root, sub), 0);
  return hits;
}

/** tea (the Gitea CLI) keeps its own token copy; true if it has a login for this server. */
export function teaHasLogin(cfg: GiteaConfig): boolean {
  const file = path.join(os.homedir(), ".config", "tea", "config.yml");
  try {
    const text = fs.readFileSync(file, "utf8").toLowerCase();
    return guardHosts(cfg).some((h) => text.includes(h));
  } catch {
    return false;
  }
}

/** The OpenClaw config file, for when the runtime can't hand over the config. */
export function readConfigFile(): any {
  const file =
    process.env.OPENCLAW_CONFIG_PATH ||
    path.join(process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw"), "openclaw.json");
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
