import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { logAction, logPath, opsToday, quotaPath, reserveOp } from "./actionlog.js";
import { type GiteaConfig, parseConfig } from "./config.js";
import { commit, push } from "./git.js";
import { decide } from "./policy.js";
import type { RunInfo } from "./runctx.js";
import { SCAN_LIMITS, scanStaged, scanUnpushed } from "./secretscan.js";

const TOKEN = "tok_0123456789abcdef0123";
const CRON: RunInfo = { agentId: "reporter", trigger: "cron", sessionId: "s-2", sessionKey: "k-2" };

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

/** A clone of a bare repo with one pushed commit, and a config pointing at a temp workdir. */
function repo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gitea-v051-"));
  const bare = path.join(tmp, "remote.git");
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare]);
  const dir = path.join(tmp, "work");
  execFileSync("git", ["clone", "--quiet", bare, dir]);
  fs.writeFileSync(path.join(dir, "README.md"), "# notes\npassword = example-not-a-real-secret-1234\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "--quiet", "-m", "init");
  sh(dir, "push", "--quiet", "origin", "HEAD:main");
  sh(dir, "switch", "--quiet", "-c", "agent/work");
  const cfg: GiteaConfig = parseConfig({
    baseUrl: "https://g.example",
    owner: "alice",
    tokenFile: path.join(tmp, "token"),
    remoteTemplate: `file://${tmp}/{owner}/{repo}.git`,
    authorName: "OpenClaw",
    authorEmail: "openclaw@example.com",
    workdir: path.join(tmp, "plugin-work"),
  });
  return { tmp, dir, cfg };
}

const stage = async (dir: string, files: Record<string, string | Buffer>) => {
  for (const [name, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), data);
  }
  sh(dir, "add", "-A");
  return sh(dir, "diff", "--cached", "--name-only").split("\n").filter(Boolean);
};

const reasons = (f: Array<{ file: string; reason: string }>) => f.map((x) => `${x.file}: ${x.reason}`).join("\n");

describe("0.5.1: secret checks read what git stores, not how the repo shows it", () => {
  it("finds the token in a binary file (NUL bytes)", async () => {
    const { dir } = repo();
    const files = await stage(dir, { "blob.bin": Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(TOKEN), Buffer.from([0, 255])]) });
    expect(reasons(await scanStaged(dir, files, [TOKEN]))).toMatch(/blob\.bin: contains the Gitea token/);
  });

  it("finds the token stored as UTF-16", async () => {
    const { dir } = repo();
    const files = await stage(dir, { "notes.txt": Buffer.from(`token: ${TOKEN}`, "utf16le") });
    expect(reasons(await scanStaged(dir, files, [TOKEN]))).toMatch(/notes\.txt: contains the Gitea token/);
  });

  it("ignores .gitattributes that hide diffs (-diff, binary, a textconv driver)", async () => {
    const { dir } = repo();
    sh(dir, "config", "diff.hide.textconv", "true"); // a driver that prints nothing
    const files = await stage(dir, {
      ".gitattributes": "*.cfg -diff\n*.ini binary\n*.conf diff=hide\n",
      "a.cfg": "api_key = AAAAAAAAAAAAAAAAAAAAAAAA\n",
      "b.ini": "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n",
      "c.conf": `x ${TOKEN}\n`,
    });
    const out = reasons(await scanStaged(dir, files, [TOKEN]));
    expect(out).toMatch(/a\.cfg: looks like a assigned secret/);
    expect(out).toMatch(/b\.ini: looks like a private key/);
    expect(out).toMatch(/c\.conf: contains the Gitea token/);
  });

  it("an attribute added in an earlier commit doesn't hide later content either", async () => {
    const { dir } = repo();
    await stage(dir, { ".gitattributes": "* -diff\n" });
    sh(dir, "commit", "--quiet", "-m", "attrs");
    const files = await stage(dir, { "x.txt": "ghp_abcdefghijklmnopqrstuvwxyz0123456789\n" });
    expect(reasons(await scanStaged(dir, files, [TOKEN]))).toMatch(/x\.txt: looks like a GitHub token/);
  });

  it("refuses compressed files, whose content can't be checked", async () => {
    const { dir } = repo();
    const files = await stage(dir, {
      "a.zip": Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]),
      "b.gz": Buffer.from([0x1f, 0x8b, 8, 0]),
      "ok.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    });
    const out = reasons(await scanStaged(dir, files, [TOKEN]));
    expect(out).toMatch(/a\.zip: is a zip archive/);
    expect(out).toMatch(/b\.gz: is a gzip file/);
    expect(out).not.toMatch(/ok\.png/);
  });

  it("fails closed past the size limits", async () => {
    const { dir } = repo();
    const old = { ...SCAN_LIMITS };
    try {
      SCAN_LIMITS.blobBytes = 100;
      const files = await stage(dir, { "big.txt": "x".repeat(500) });
      await expect(scanStaged(dir, files, [TOKEN])).rejects.toThrow(/over the .* that can be checked/);
      SCAN_LIMITS.blobBytes = old.blobBytes;
      SCAN_LIMITS.totalBytes = 600;
      await stage(dir, { "big2.txt": "y".repeat(400) });
      await expect(scanStaged(dir, [...files, "big2.txt"], [TOKEN])).rejects.toThrow(/at once/);
    } finally {
      Object.assign(SCAN_LIMITS, old);
    }
  });

  it("commit() refuses, unstages and leaves no commit", async () => {
    const { dir, cfg } = repo();
    const head = sh(dir, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(dir, "data.bin"), Buffer.concat([Buffer.from([0]), Buffer.from(TOKEN)]));
    await expect(commit(cfg, dir, "add data", undefined, [TOKEN])).rejects.toThrow(/Refused to commit[\s\S]*data\.bin: contains the Gitea token/);
    expect(sh(dir, "rev-parse", "HEAD").trim()).toBe(head);
    expect(sh(dir, "diff", "--cached", "--name-only").trim()).toBe("");
  });

  it("commit() still allows ordinary changes, including files with an old example line", async () => {
    const { dir, cfg } = repo();
    fs.appendFileSync(path.join(dir, "README.md"), "more text\n");
    fs.writeFileSync(path.join(dir, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
    const r = await commit(cfg, dir, "update", undefined, [TOKEN]);
    expect(r.files.sort()).toEqual(["README.md", "pic.png"]);
  });
});

describe("0.5.1: push checks every blob the server doesn't have", () => {
  it("refuses a commit made outside the plugin that carries the token", async () => {
    const { dir, cfg } = repo();
    fs.writeFileSync(path.join(dir, "leak.txt"), `here ${TOKEN}\n`);
    sh(dir, "add", ".");
    sh(dir, "commit", "--quiet", "-m", "made with plain git");
    await expect(push(cfg, dir, [TOKEN])).rejects.toThrow(/Refused to push[\s\S]*leak\.txt: contains the Gitea token/);
    expect(sh(dir, "ls-remote", "origin", "refs/heads/agent/work").trim()).toBe(""); // nothing pushed
  });

  it("refuses secrets files and compressed files added outside the plugin", async () => {
    const { dir, cfg } = repo();
    fs.writeFileSync(path.join(dir, ".env"), "A=1\n");
    fs.writeFileSync(path.join(dir, "x.zip"), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    sh(dir, "add", ".");
    sh(dir, "commit", "--quiet", "-m", "plain git");
    const out = reasons(await scanUnpushed(dir, [TOKEN]));
    expect(out).toMatch(/\.env: file name looks like a secrets file/);
    expect(out).toMatch(/x\.zip: is a zip archive/);
  });

  it("doesn't recheck content the server already has, and pushes clean work", async () => {
    const { dir, cfg } = repo();
    // README.md (on the server) has an example "password =" line; an edit to it is fine.
    fs.appendFileSync(path.join(dir, "README.md"), "edit\n");
    sh(dir, "commit", "--quiet", "-am", "edit");
    expect(await scanUnpushed(dir, [TOKEN])).toEqual([]);
    const r = await push(cfg, dir, [TOKEN]);
    expect(r.branch).toBe("agent/work");
    expect(sh(dir, "ls-remote", "origin", "refs/heads/agent/work").trim()).not.toBe("");
    expect(await scanUnpushed(dir, [TOKEN])).toEqual([]); // nothing left to send
  });
});

describe("0.5.1: the daily limits survive action-log rotation", () => {
  it("keeps the count when actions.jsonl is rotated the same day", async () => {
    const { cfg } = repo();
    cfg.dailyCaps = { prs: 2, issues: 5, comments: 5 };
    expect(reserveOp(cfg, CRON, "gitea_open_pr", "alice/notes", "pr_created", true)).toBeNull();
    expect(reserveOp(cfg, CRON, "gitea_open_pr", "alice/notes", "pr_created", true)).toBeNull();
    expect(reserveOp(cfg, CRON, "gitea_open_pr", "alice/notes", "pr_created", true)).toMatch(/Daily limit reached/);
    // Rotate the action log, as logAction does past 5 MB, and fill it with other lines.
    fs.renameSync(logPath(cfg), `${logPath(cfg)}.1`);
    fs.writeFileSync(logPath(cfg), "x".repeat(6 * 1024 * 1024));
    logAction(cfg, { agent: "reporter", trigger: "cron", session: "s", tool: "gitea_status", repo: "", ok: true, result: "ok" });
    expect(opsToday(cfg, CRON, "pr_created")).toBe(2);
    expect(reserveOp(cfg, CRON, "gitea_open_pr", "alice/notes", "pr_created", true)).toMatch(/Daily limit reached/);
    expect(await decide("gitea_open_pr", { repo: "notes" }, cfg, undefined as any, CRON)).toMatchObject({ kind: "block" });
  });

  it("still counts a 0.5.0 reservation from earlier the same day (upgrade)", () => {
    const { cfg } = repo();
    cfg.dailyCaps = { prs: 1, issues: 5, comments: 5 };
    logAction(cfg, { agent: "reporter", trigger: "cron", session: "s", tool: "gitea_open_pr", repo: "alice/notes", ok: true, result: "reserved", op: "pr_created" });
    expect(reserveOp(cfg, CRON, "gitea_open_pr", "alice/notes", "pr_created", true)).toMatch(/Daily limit reached/);
  });

  it("fails closed when today's record can't be read or written", async () => {
    const { cfg } = repo();
    fs.mkdirSync(quotaPath(cfg), { recursive: true }); // a folder where the file goes: unreadable
    expect(opsToday(cfg, CRON, "pr_created")).toBe(Number.POSITIVE_INFINITY);
    expect(reserveOp(cfg, CRON, "gitea_open_pr", "alice/notes", "pr_created", true)).toMatch(/Couldn't read today's daily-limit record/);
    expect(await decide("gitea_open_issue", { repo: "notes" }, cfg, undefined as any, CRON)).toMatchObject({ kind: "block", reason: /daily-limit record/ });

    const b = repo().cfg;
    fs.mkdirSync(path.dirname(path.dirname(quotaPath(b))), { recursive: true });
    fs.writeFileSync(path.dirname(quotaPath(b)), "not a folder");
    expect(reserveOp(b, CRON, "gitea_open_pr", "alice/notes", "pr_created", true)).toMatch(/Couldn't (read|record)/);
  });

  it("starts fresh the next day and removes week-old records", () => {
    const { cfg } = repo();
    cfg.dailyCaps = { prs: 1, issues: 5, comments: 5 };
    const old = new Date(Date.now() - 10 * 24 * 3600_000);
    expect(reserveOp(cfg, CRON, "gitea_open_pr", "alice/notes", "pr_created", true, old)).toBeNull();
    expect(fs.existsSync(quotaPath(cfg, old))).toBe(true);
    expect(reserveOp(cfg, CRON, "gitea_open_pr", "alice/notes", "pr_created", true)).toBeNull();
    expect(fs.existsSync(quotaPath(cfg, old))).toBe(false);
    expect(reserveOp(cfg, CRON, "gitea_open_pr", "alice/notes", "pr_created", true)).toMatch(/Daily limit/);
  });
});
