import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type GiteaConfig, type RepoRule, checkoutDir, expandHome, remoteUrl } from "./config.js";
import { agentBranch } from "./guards.js";
import { scanStaged, scanUnpushed } from "./secretscan.js";

export interface GitResult {
  stdout: string;
  stderr: string;
}

function sshCommand(cfg: GiteaConfig): string {
  const parts = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new"];
  if (cfg.sshKeyFile) parts.push("-o", "IdentitiesOnly=yes", "-i", JSON.stringify(expandHome(cfg.sshKeyFile)));
  return parts.join(" ");
}

export function git(cfg: GiteaConfig, args: string[], cwd?: string, timeoutMs = 120_000): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      // No hooks: a repo's own hooks or a hooksPath setting never run for plugin operations.
      ["-c", "core.hooksPath=/dev/null", ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 20 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_SSH_COMMAND: sshCommand(cfg),
          GIT_TERMINAL_PROMPT: "0",
          LC_ALL: "C",
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message).trim().split("\n").slice(-6).join("\n");
          reject(new Error(`git ${args[0]} failed: ${msg}`));
        } else resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
      },
    );
  });
}

async function refExists(cfg: GiteaConfig, dir: string, ref: string): Promise<boolean> {
  try {
    await git(cfg, ["rev-parse", "--verify", "--quiet", ref], dir);
    return true;
  } catch {
    return false;
  }
}

/** True if commit `a` is contained in `b` (b is a or descends from it). */
async function isAncestor(cfg: GiteaConfig, dir: string, a: string, b: string): Promise<boolean> {
  try {
    await git(cfg, ["merge-base", "--is-ancestor", a, b], dir);
    return true;
  } catch {
    return false;
  }
}

export async function currentBranch(cfg: GiteaConfig, dir: string): Promise<string> {
  return (await git(cfg, ["rev-parse", "--abbrev-ref", "HEAD"], dir)).stdout.trim();
}

export function hasCheckout(cfg: GiteaConfig, full: string): boolean {
  return fs.existsSync(path.join(checkoutDir(cfg, full), ".git"));
}

/** Clone the repo, or fetch if it's already there. Returns the checkout folder. */
export async function ensureClone(cfg: GiteaConfig, full: string): Promise<string> {
  const dir = checkoutDir(cfg, full);
  if (fs.existsSync(path.join(dir, ".git"))) {
    await git(cfg, ["fetch", "--prune", "origin"], dir);
  } else {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    await git(cfg, ["clone", "--quiet", remoteUrl(cfg, full), dir]);
  }
  return dir;
}

export interface CheckoutResult {
  dir: string;
  branch: string;
  base: string;
  created: boolean;
}

/**
 * Put the checkout on `branch`. New branches start from the latest default branch.
 * The default branch itself may only be checked out in direct-push repos.
 */
export async function checkout(
  cfg: GiteaConfig,
  full: string,
  requested: string,
  defaultBranch: string,
  rule: RepoRule,
): Promise<CheckoutResult> {
  const dir = await ensureClone(cfg, full);
  let branch: string;
  if (requested === defaultBranch) {
    if (rule !== "direct-push") {
      throw new Error(
        `Refused: ${full} is pr-only, so work can't be done on ${defaultBranch}. ` +
          `Check out a new branch (e.g. "${cfg.branchPrefix}my-change") and open a PR.`,
      );
    }
    branch = defaultBranch;
  } else {
    branch = agentBranch(cfg.branchPrefix, requested);
  }

  const dirty = (await git(cfg, ["status", "--porcelain"], dir)).stdout.trim();
  const cur = await currentBranch(cfg, dir).catch(() => "");
  if (dirty && cur !== branch) {
    throw new Error(
      `The checkout of ${full} has uncommitted changes on ${cur}. Commit them (gitea_commit) or ask the owner what to do before switching to ${branch}.`,
    );
  }

  const local = await refExists(cfg, dir, `refs/heads/${branch}`);
  const remote = await refExists(cfg, dir, `refs/remotes/origin/${branch}`);
  let created = false;
  if (local) {
    // Check before switching, so a refusal really leaves the checkout as it was.
    if (remote) {
      const behind = await isAncestor(cfg, dir, branch, `origin/${branch}`);
      const ahead = await isAncestor(cfg, dir, `origin/${branch}`, branch);
      if (!behind && !ahead) {
        throw new Error(
          `Local ${branch} and origin/${branch} have diverged in ${full}: each has commits the other lacks. ` +
            `This plugin never force-pushes or discards commits, so ask the owner what to do. Nothing was changed${cur ? `; the checkout is still on ${cur}` : ""}.`,
        );
      }
    }
    if (cur !== branch) await git(cfg, ["checkout", "--quiet", branch], dir);
    if (remote) await git(cfg, ["merge", "--ff-only", "--quiet", `origin/${branch}`], dir);
  } else if (remote) {
    await git(cfg, ["checkout", "--quiet", "-b", branch, "--track", `origin/${branch}`], dir);
  } else {
    await git(cfg, ["checkout", "--quiet", "--no-track", "-b", branch, `origin/${defaultBranch}`], dir);
    created = true;
  }
  return { dir, branch, base: defaultBranch, created };
}

export interface CommitResult {
  sha: string;
  files: string[];
}

function ident(cfg: GiteaConfig): string[] {
  return ["-c", `user.name=${cfg.authorName}`, "-c", `user.email=${cfg.authorEmail}`];
}

/** The message with a trailer block (Agent-Id: ..., Agent-Trigger: ...) at the end. */
export function withTrailers(message: string, trailerLines: string[]): string {
  const m = message.trim();
  return trailerLines.length ? `${m}\n\n${trailerLines.join("\n")}` : m;
}

/** Stage `paths` (or everything), refuse secrets, and commit with the configured identity. */
export async function commit(
  cfg: GiteaConfig,
  dir: string,
  message: string,
  paths: string[] | undefined,
  knownSecrets: string[],
  trailerLines: string[] = [],
): Promise<CommitResult> {
  if (!message || !message.trim()) throw new Error("Give a commit message that says what changed and why.");
  if (paths && paths.length) {
    // Paths already removed with gitea_remove_file are staged and gone from disk and index;
    // git add would fail on them, and the commit takes them anyway.
    const indexed = (await git(cfg, ["ls-files", "--", ...paths], dir)).stdout.split("\n").filter(Boolean);
    const present = paths.filter((p) => fs.existsSync(path.join(dir, p)) || indexed.some((f) => f === p || f.startsWith(`${p}/`)));
    if (present.length) await git(cfg, ["add", "-A", "--", ...present], dir);
  } else {
    await git(cfg, ["add", "-A"], dir);
  }
  const files = (await git(cfg, ["diff", "--cached", "--name-only", "--no-renames"], dir)).stdout.split("\n").filter(Boolean);
  if (!files.length) throw new Error("Nothing to commit: no changes are staged.");

  // Names, added lines and the raw staged content (see secretscan.ts). Content
  // that can't be checked is refused, and nothing stays staged either way.
  let problems: string[];
  try {
    problems = (await scanStaged(dir, files, knownSecrets)).map((f) => `${f.file}: ${f.reason}`);
  } catch (e) {
    await git(cfg, ["reset", "--quiet"], dir).catch(() => undefined);
    throw new Error(`${(e as Error).message}\nNothing was committed and the files were unstaged.`);
  }
  if (problems.length) {
    await git(cfg, ["reset", "--quiet"], dir).catch(() => undefined);
    throw new Error(
      `Refused to commit: possible secrets.\n- ${problems.join("\n- ")}\n` +
        `Nothing was committed and the files were unstaged. Remove the secret, or ask the owner if this is a false alarm.`,
    );
  }

  await git(cfg, [...ident(cfg), "commit", "--quiet", "--no-verify", "-m", withTrailers(message, trailerLines)], dir);
  const sha = (await git(cfg, ["rev-parse", "HEAD"], dir)).stdout.trim();
  return { sha, files };
}

/**
 * Push the current branch. Never forces. Every blob the server doesn't have yet
 * is checked first, so a commit made outside the plugin can't carry the token,
 * a secrets file or content that can't be checked.
 */
export async function push(cfg: GiteaConfig, dir: string, knownSecrets: string[] = []): Promise<{ branch: string; output: string }> {
  const branch = await currentBranch(cfg, dir);
  if (!branch || branch === "HEAD") throw new Error("The checkout isn't on a branch; run gitea_checkout first.");
  const found = await scanUnpushed(dir, knownSecrets);
  if (found.length) {
    throw new Error(
      `Refused to push: possible secrets in commits that aren't on the server yet.\n- ${found.map((f) => `${f.file}: ${f.reason}`).join("\n- ")}\n` +
        "Nothing was pushed. Remove the secret from those commits, or ask the owner.",
    );
  }
  const r = await git(cfg, ["push", "--porcelain", "-u", "origin", `HEAD:refs/heads/${branch}`], dir);
  return { branch, output: (r.stdout + r.stderr).trim() };
}

/** Commits on the current branch that aren't on origin yet. */
export async function unpushedCount(cfg: GiteaConfig, dir: string, branch: string, base: string): Promise<number> {
  const upstream = (await refExists(cfg, dir, `refs/remotes/origin/${branch}`)) ? `origin/${branch}` : `origin/${base}`;
  const out = (await git(cfg, ["rev-list", "--count", `${upstream}..HEAD`], dir)).stdout.trim();
  return Number(out) || 0;
}

/** Remove a file or folder from the checkout and stage it (git rm). Nothing leaves the machine. */
export async function removePath(cfg: GiteaConfig, dir: string, rel: string): Promise<string[]> {
  const out = (await git(cfg, ["rm", "-r", "--", rel], dir)).stdout;
  return out
    .split("\n")
    .map((l) => l.replace(/^rm '(.*)'$/, "$1").trim())
    .filter(Boolean);
}

/** Move or rename a file or folder in the checkout and stage it (git mv). */
export async function movePath(cfg: GiteaConfig, dir: string, from: string, to: string): Promise<void> {
  fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
  await git(cfg, ["mv", "--", from, to], dir);
}

export interface SyncResult {
  /** "up-to-date": nothing to do; "merged": a merge commit was made. */
  status: "up-to-date" | "merged";
  behind: number;
  sha?: string;
}

/**
 * Bring the current branch up to date with origin/<base> by merging it in (a merge
 * commit, never a rebase, so a pushed branch never needs a force-push). On a conflict
 * the merge is aborted, the branch stays as it was, and the error lists the files.
 */
export async function syncBranch(
  cfg: GiteaConfig,
  dir: string,
  base: string,
  trailerLines: string[] = [],
): Promise<SyncResult> {
  if ((await git(cfg, ["status", "--porcelain"], dir)).stdout.trim()) {
    throw new Error("The checkout has uncommitted changes. Commit them (gitea_commit) before syncing.");
  }
  await git(cfg, ["fetch", "--prune", "origin"], dir);
  const behind = Number((await git(cfg, ["rev-list", "--count", `HEAD..origin/${base}`], dir)).stdout.trim()) || 0;
  if (!behind) return { status: "up-to-date", behind: 0 };
  const branch = await currentBranch(cfg, dir);
  const msg = withTrailers(`Merge ${base} into ${branch}`, trailerLines);
  try {
    await git(cfg, [...ident(cfg), "merge", "--no-ff", "--no-verify", "--quiet", "-m", msg, `origin/${base}`], dir);
  } catch (e) {
    const conflicts = (await git(cfg, ["diff", "--name-only", "--diff-filter=U"], dir).catch(() => ({ stdout: "" }))).stdout
      .split("\n")
      .filter(Boolean);
    await git(cfg, ["merge", "--abort"], dir).catch(() => undefined);
    if (conflicts.length) {
      throw new Error(
        `Can't bring ${branch} up to date: ${base} changed the same lines in ${conflicts.join(", ")}. ` +
          "Nothing was changed. Tell the owner; resolving the conflict needs a person.",
      );
    }
    throw e;
  }
  const sha = (await git(cfg, ["rev-parse", "HEAD"], dir)).stdout.trim();
  return { status: "merged", behind, sha };
}

/** Subjects of commits on HEAD that aren't on any origin branch yet (newest first, up to `max`). */
export async function unpushedSubjects(cfg: GiteaConfig, dir: string, max = 10): Promise<string[]> {
  const out = (await git(cfg, ["log", `--max-count=${max}`, "--format=%h %s", "HEAD", "--not", "--remotes=origin"], dir)).stdout;
  return out.split("\n").filter(Boolean);
}

export interface CheckoutState {
  repo: string;
  dir: string;
  branch: string;
  /** Changed or untracked files not committed. */
  dirty: number;
  /** Commits not on any origin branch. */
  unpushed: number;
}

/** Every checkout under the workdir with uncommitted or unpushed work. */
export async function checkoutStates(cfg: GiteaConfig): Promise<CheckoutState[]> {
  const root = expandHome(cfg.workdir);
  const out: CheckoutState[] = [];
  let owners: string[] = [];
  try {
    owners = fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory());
  } catch {
    return out;
  }
  for (const owner of owners) {
    for (const name of fs.readdirSync(path.join(root, owner))) {
      const dir = path.join(root, owner, name);
      if (!fs.existsSync(path.join(dir, ".git"))) continue;
      try {
        const dirty = (await git(cfg, ["status", "--porcelain"], dir, 10_000)).stdout.split("\n").filter(Boolean).length;
        const unpushed =
          Number((await git(cfg, ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"], dir, 10_000)).stdout.trim()) || 0;
        const branch = await currentBranch(cfg, dir);
        if (dirty || unpushed) out.push({ repo: `${owner}/${name}`, dir, branch, dirty, unpushed });
      } catch {
        /* not a usable checkout */
      }
    }
  }
  return out;
}
