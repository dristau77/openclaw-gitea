import { execFile } from "node:child_process";
import * as path from "node:path";
import { type GiteaConfig, expandHome } from "./config.js";
import { DATA_RULE, noteWithData } from "./promptdata.js";
import { guardHosts } from "./shellguard.js";

/**
 * PR offers. Claude Code asks "want me to open a PR?" when it has changed files that
 * belong in a repo. This gives an OpenClaw agent the same habit: the plugin notes files
 * the agent changes in git repos that live on the Gitea server (or in the plugin's own
 * checkouts), and at the start of the agent's next turn it adds a short note so the agent
 * asks the owner once. Each change is offered once.
 */

export interface PendingWork {
  /** "owner/repo" on the Gitea server. */
  repo: string;
  /** Local folder of the repo: an outside clone (e.g. the agent's workspace) or the plugin's checkout. */
  dir: string;
  /** True when dir is the plugin's own checkout (work is already on a branch there). */
  checkout: boolean;
  /** Repo-relative paths, up to 20. */
  files: string[];
}

function run(args: string[], cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: 3000 }, (err, stdout) => resolve(err ? null : String(stdout).trim()));
  });
}

/** "owner/repo" from a remote URL on one of `hosts`, or null. */
export function repoFromRemote(url: string, hosts: string[]): string | null {
  const u = url.trim();
  let host = "";
  let p = "";
  const scp = u.match(/^(?:[^@\s/]+@)?([^:\s/]+):(?!\/)(.+)$/); // git@host:owner/repo.git
  if (/^[a-z+]+:\/\//i.test(u)) {
    try {
      const parsed = new URL(u);
      host = parsed.hostname.toLowerCase();
      p = parsed.pathname;
    } catch {
      return null;
    }
  } else if (scp) {
    host = scp[1].toLowerCase();
    p = scp[2];
  } else {
    return null;
  }
  if (!hosts.includes(host)) return null;
  const parts = p.replace(/^\/+/, "").replace(/\.git\/?$/, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

/** "owner/repo" of a local folder's Gitea remote, or null. */
export async function giteaRepoOfDir(dir: string, hosts: string[]): Promise<string | null> {
  const remotes = (await run(["remote", "-v"], dir)) ?? "";
  for (const line of remotes.split("\n")) {
    const r = repoFromRemote(line.split(/\s+/)[1] ?? "", hosts);
    if (r) return r;
  }
  return null;
}

/** File paths named by a core write/edit/apply_patch call. Relative ones are taken from `base`. */
export function changedPaths(toolName: string, params: Record<string, unknown>, base: string): string[] {
  const out: string[] = [];
  const add = (p: unknown) => {
    if (typeof p !== "string" || !p.trim()) return;
    const e = expandHome(p.trim());
    out.push(path.isAbsolute(e) ? e : base ? path.resolve(base, e) : "");
  };
  if (toolName === "write" || toolName === "edit") {
    for (const k of ["path", "file_path", "filePath", "file"]) add(params[k]);
  } else if (toolName === "apply_patch") {
    const text = Object.values(params).filter((v) => typeof v === "string").join("\n");
    for (const m of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) add(m[1]);
    for (const m of text.matchAll(/^\*\*\* Move to: (.+)$/gm)) add(m[1]);
  }
  return [...new Set(out.filter(Boolean))];
}

export class OfferTracker {
  private pending = new Map<string, Map<string, PendingWork>>();
  private repoCache = new Map<string, { at: number; repo: string | null }>();

  constructor(private cfg: () => GiteaConfig) {}

  /** Which Gitea repo a local repo folder belongs to (cached for 10 minutes). */
  private async repoOf(top: string): Promise<{ repo: string; checkout: boolean } | null> {
    const cfg = this.cfg();
    const work = path.resolve(expandHome(cfg.workdir));
    const rel = path.relative(work, top);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      const parts = rel.split(path.sep);
      return parts.length === 2 ? { repo: parts.join("/"), checkout: true } : null;
    }
    const hit = this.repoCache.get(top);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.repo ? { repo: hit.repo, checkout: false } : null;
    const remotes = (await run(["remote", "-v"], top)) ?? "";
    let repo: string | null = null;
    for (const line of remotes.split("\n")) {
      const url = line.split(/\s+/)[1];
      if (url && (repo = repoFromRemote(url, guardHosts(cfg)))) break;
    }
    this.repoCache.set(top, { at: Date.now(), repo });
    return repo ? { repo, checkout: false } : null;
  }

  /** The agent changed these files (absolute paths) in this session. */
  async noteFiles(sessionKey: string, files: string[]): Promise<void> {
    if (!sessionKey) return;
    for (const f of files) {
      const top = await run(["rev-parse", "--show-toplevel"], path.dirname(f));
      if (!top) continue;
      const topAbs = path.resolve(top);
      const info = await this.repoOf(topAbs);
      if (!info) continue;
      this.add(sessionKey, { repo: info.repo, dir: topAbs, checkout: info.checkout, files: [path.relative(topAbs, f).split(path.sep).join("/")] });
    }
  }

  /** The agent changed files in the plugin's checkout of `repo` (gitea_write_file, gitea_commit...). */
  noteCheckout(sessionKey: string, repo: string, files: string[] = []): void {
    if (!sessionKey) return;
    const [owner, name] = repo.split("/");
    const dir = path.join(path.resolve(expandHome(this.cfg().workdir)), owner, name);
    this.add(sessionKey, { repo, dir, checkout: true, files });
  }

  /** The work in `repo` went out (pushed to its default branch, or a PR was opened). */
  clear(sessionKey: string, repo: string): void {
    const m = this.pending.get(sessionKey);
    if (!m) return;
    for (const [k, w] of m) if (w.repo === repo) m.delete(k);
  }

  /** Everything waiting for this session, and forget it: each change is offered once. */
  take(sessionKey: string): PendingWork[] {
    const m = this.pending.get(sessionKey);
    if (!m || !m.size) return [];
    this.pending.delete(sessionKey);
    return [...m.values()];
  }

  private add(sessionKey: string, w: PendingWork): void {
    if ((this.cfg().offerSkipRepos ?? []).includes(w.repo.toLowerCase())) return;
    let m = this.pending.get(sessionKey);
    if (!m) {
      m = new Map();
      this.pending.set(sessionKey, m);
      if (this.pending.size > 200) this.pending.delete(this.pending.keys().next().value as string);
    }
    const key = `${w.repo}\0${w.dir}`;
    const cur = m.get(key);
    if (cur) {
      for (const f of w.files) if (!cur.files.includes(f) && cur.files.length < 20) cur.files.push(f);
    } else {
      m.set(key, { ...w, files: w.files.slice(0, 20) });
    }
  }
}

/** One data row per piece of work: repo, where it is, and up to 8 file names. */
function row(w: PendingWork): Record<string, unknown> {
  return {
    repo: w.repo,
    where: w.checkout ? "plugin checkout (committed or not, no PR yet)" : "changed in place",
    ...(w.checkout ? {} : { folder: w.dir }),
    files: w.files.slice(0, 8),
    ...(w.files.length > 8 ? { more_files: w.files.length - 8 } : {}),
  };
}

const HOW =
  "To do it: gitea_checkout a branch, then gitea_copy_in the files from the local folder (for work in the plugin's checkout skip that), " +
  "gitea_commit (say what and why), gitea_push and gitea_open_pr, and give the owner the link.";

/**
 * The note added to the agent's next turn. The instructions are fixed text;
 * repo names, folders and file names are only in the escaped data block.
 */
export function offerNote(work: PendingWork[], automated: boolean): string {
  const rows = work.map(row);
  if (automated) {
    return noteWithData(
      `[gitea plugin] This run changed files that belong to repos on the Gitea server, and they aren't in a PR yet. ${DATA_RULE}`,
      rows,
      "This is an automated run, so don't ask anyone: put this work in one PR per repo for this job, with a body that says what changed and why. " +
        `Never push to a default branch. ${HOW}`,
    );
  }
  return noteWithData(
    `[gitea plugin] Earlier in this conversation you changed files that belong to repos on the Gitea server, and they aren't in a PR yet. ${DATA_RULE}`,
    rows,
    "Ask the owner once, in a short sentence at the end of your reply, whether to put this work in a PR. " +
      "If they already said no, or the change was only temporary, don't ask. Don't ask again about these files. " +
      HOW,
  );
}

/** Standing note for automated runs, so a job that changes repo files ends with a PR. */
export const AUTOMATED_NOTE =
  "[gitea plugin] Automated run: if this job changes files that belong to a repo on the Gitea server, finish by putting them in a PR " +
  "(one per repo for this job) with the gitea_* tools, with a body that says what changed and why. Don't ask anyone first, " +
  "never push to a default branch, and don't create repos or close PRs.";
