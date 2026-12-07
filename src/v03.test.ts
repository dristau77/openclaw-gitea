import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { automatedCountToday, logAction, logPath, todaysActions } from "./actionlog.js";
import { GiteaApi } from "./api.js";
import { type GiteaConfig, parseConfig } from "./config.js";
import { checkoutStates } from "./git.js";
import entry from "./index.js";
import { OfferTracker, changedPaths, offerNote, repoFromRemote } from "./offers.js";
import { decide } from "./policy.js";
import { RunContexts, type RunInfo, isAutomated, trailers } from "./runctx.js";
import { guardHosts, inspectText } from "./shellguard.js";
import { buildTools, invoke } from "./tools.js";

const TOKEN = "tok_0123456789abcdef0123";
const USER: RunInfo = { agentId: "orchestrator", trigger: "user", sessionId: "s-1", sessionKey: "k-1" };
const CRON: RunInfo = { agentId: "reporter", trigger: "cron", sessionId: "s-2", sessionKey: "k-2" };

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

function setup(extra: Record<string, unknown> = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gitea-v03-"));
  const bare = path.join(tmp, "remotes", "alice", "notes.git");
  fs.mkdirSync(bare, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare]);
  const seed = path.join(tmp, "seed");
  execFileSync("git", ["clone", "--quiet", bare, seed]);
  fs.writeFileSync(path.join(seed, "README.md"), "# notes\n");
  fs.mkdirSync(path.join(seed, "docs"));
  fs.writeFileSync(path.join(seed, "docs", "old.md"), "old\n");
  sh(seed, "add", ".");
  sh(seed, "commit", "--quiet", "-m", "init");
  sh(seed, "push", "--quiet", "origin", "HEAD:main");

  const tokenFile = path.join(tmp, "token");
  fs.writeFileSync(tokenFile, TOKEN + "\n", { mode: 0o600 });
  const ws = path.join(tmp, "workspace");
  fs.mkdirSync(ws);
  const cfg: GiteaConfig = parseConfig({
    baseUrl: "https://g.example",
    owner: "alice",
    tokenFile,
    remoteTemplate: `file://${tmp}/remotes/{owner}/{repo}.git`,
    authorName: "OpenClaw",
    authorEmail: "openclaw@example.com",
    workdir: path.join(tmp, "work"),
    ...extra,
  });

  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const openPrs: any[] = [];
  const fake: typeof fetch = (async (url: any, init: any) => {
    const p = String(url).replace("https://g.example/api/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: p, body });
    const json = (o: any, status = 200) => new Response(JSON.stringify(o), { status });
    if (method === "GET" && p === "/repos/alice/notes")
      return json({ full_name: "alice/notes", default_branch: "main", html_url: "https://g.example/alice/notes", private: true });
    if (method === "GET" && p.startsWith("/repos/alice/notes/pulls?state=open")) return json(openPrs);
    if (method === "POST" && p === "/repos/alice/notes/pulls") {
      const pr = { number: 20 + openPrs.length, title: body.title, head: { ref: body.head }, base: { ref: body.base }, html_url: "https://g.example/alice/notes/pulls/x" };
      openPrs.push(pr);
      return json(pr, 201);
    }
    if (method === "POST" && p === "/repos/alice/notes/issues/5/comments") return json({ html_url: "https://g.example/c/1" }, 201);
    if (method === "GET" && p === "/repos/alice/notes/pulls/7")
      return json({ number: 7, title: "theirs", state: "open", head: { ref: "feature/x" }, base: { ref: "main" }, html_url: "u", user: { login: "bob" } });
    if (method === "GET" && p.startsWith("/repos/alice/notes/pulls/7/files")) return json([]);
    if (method === "GET" && p === "/repos/alice/notes/issues/7/comments") return json([]);
    if (method === "GET" && p === "/repos/alice/notes/pulls/7/reviews")
      return json([
        { id: 1, state: "REQUEST_CHANGES", body: "Please fix the path", user: { login: "dave" }, submitted_at: "2026-12-06T10:00:00Z", comments_count: 1 },
        { id: 2, state: "PENDING", body: "draft", user: { login: "dave" }, comments_count: 0 },
      ]);
    if (method === "GET" && p === "/repos/alice/notes/pulls/7/reviews/1/comments")
      return json([{ path: "docs/a.md", position: 3, body: "typo here" }]);
    return json({ message: "unexpected" }, 500);
  }) as any;

  const api = new GiteaApi(cfg, TOKEN, fake);
  const env = { config: () => cfg, api: () => api, token: () => TOKEN, copyRoots: () => [ws] };
  const tools = Object.fromEntries(buildTools(env).map((t) => [t.name, t]));
  const run = (name: string, params: any, r: RunInfo = USER) => invoke(tools[name], env, "call", params, r);
  const dir = path.join(cfg.workdir, "alice", "notes");
  return { tmp, bare, seed, ws, cfg, api, calls, run, dir, openPrs };
}

describe("attribution and existing PRs", () => {
  it("adds agent trailers to commits and names the agent in the PR footer", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "t" }, CRON);
    await e.run("gitea_write_file", { repo: "notes", path: "a.md", content: "a" }, CRON);
    await e.run("gitea_commit", { repo: "notes", message: "Add a" }, CRON);
    const msg = execFileSync("git", ["log", "-1", "--format=%B"], { cwd: e.dir, encoding: "utf8" });
    expect(msg).toContain("Add a\n\nAgent-Id: reporter\nAgent-Trigger: cron\nAgent-Session: s-2");
    await e.run("gitea_push", { repo: "notes" }, CRON);
    await e.run("gitea_open_pr", { repo: "notes", title: "A", body: "Why." }, CRON);
    const post = e.calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"));
    expect(post?.body.body).toContain("OpenClaw agent `reporter` during a scheduled run");
  });

  it("returns the open PR instead of opening a second one for the same branch", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "twice" });
    await e.run("gitea_write_file", { repo: "notes", path: "a.md", content: "a" });
    await e.run("gitea_commit", { repo: "notes", message: "a" });
    await e.run("gitea_push", { repo: "notes" });
    const first = await e.run("gitea_open_pr", { repo: "notes", title: "A", body: "b" });
    const second = await e.run("gitea_open_pr", { repo: "notes", title: "A again", body: "b" });
    expect(second.details.number).toBe(first.details.number);
    expect(second.details.existing).toBe(true);
    expect(e.calls.filter((c) => c.method === "POST" && c.path.endsWith("/pulls")).length).toBe(1);
  });

  it("puts a footer on comments", async () => {
    const e = setup();
    await e.run("gitea_comment", { repo: "notes", number: 5, body: "Done." });
    expect(e.calls.find((c) => c.method === "POST")?.body.body).toMatch(/^Done\.\n\n---\n_Posted by OpenClaw agent `orchestrator`/);
  });
});

describe("remove, move, sync", () => {
  it("removes a file on a branch; the removal reaches the pushed branch only", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "rm" });
    const r = await e.run("gitea_remove_file", { repo: "notes", path: "docs/old.md" });
    expect(r.details.files).toEqual(["docs/old.md"]);
    await e.run("gitea_commit", { repo: "notes", message: "Remove old doc", paths: ["docs/old.md"] });
    await e.run("gitea_push", { repo: "notes" });
    const onBranch = execFileSync("git", ["--git-dir", e.bare, "ls-tree", "-r", "--name-only", "openclaw/rm"], { encoding: "utf8" });
    const onMain = execFileSync("git", ["--git-dir", e.bare, "ls-tree", "-r", "--name-only", "main"], { encoding: "utf8" });
    expect(onBranch).not.toContain("docs/old.md");
    expect(onMain).toContain("docs/old.md");
  });

  it("refuses removal on the default branch of a pr-only repo and outside the repo", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "x" });
    await expect(e.run("gitea_remove_file", { repo: "notes", path: "../../token" })).rejects.toThrow(/outside/);
    execFileSync("git", ["checkout", "--quiet", "main"], { cwd: e.dir });
    await expect(e.run("gitea_remove_file", { repo: "notes", path: "README.md" })).rejects.toThrow(/pr-only/);
    expect(fs.existsSync(path.join(e.dir, "README.md"))).toBe(true);
  });

  it("moves a file", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "mv" });
    await e.run("gitea_move_file", { repo: "notes", from: "docs/old.md", to: "archive/old.md" });
    expect(fs.existsSync(path.join(e.dir, "archive", "old.md"))).toBe(true);
    const c = await e.run("gitea_commit", { repo: "notes", message: "Move" });
    expect(c.details.files).toEqual(expect.arrayContaining(["archive/old.md", "docs/old.md"]));
  });

  it("merges new default-branch commits into the work branch", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "sync" });
    await e.run("gitea_write_file", { repo: "notes", path: "mine.md", content: "mine" });
    await e.run("gitea_commit", { repo: "notes", message: "mine" });
    expect((await e.run("gitea_sync_branch", { repo: "notes" })).details.status).toBe("up-to-date");
    fs.writeFileSync(path.join(e.seed, "theirs.md"), "theirs");
    sh(e.seed, "add", ".");
    sh(e.seed, "commit", "--quiet", "-m", "theirs");
    sh(e.seed, "push", "--quiet", "origin", "HEAD:main");
    const r = await e.run("gitea_sync_branch", { repo: "notes" }, CRON);
    expect(r.details).toMatchObject({ status: "merged", behind: 1 });
    expect(fs.existsSync(path.join(e.dir, "theirs.md"))).toBe(true);
    const parents = execFileSync("git", ["log", "-1", "--format=%P%n%B"], { cwd: e.dir, encoding: "utf8" });
    expect(parents.split("\n")[0].split(" ").length).toBe(2);
    expect(parents).toContain("Agent-Trigger: cron");
  });

  it("stops on a conflict, lists the files and leaves the branch as it was", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "conflict" });
    await e.run("gitea_write_file", { repo: "notes", path: "README.md", content: "# mine\n" });
    await e.run("gitea_commit", { repo: "notes", message: "mine" });
    const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: e.dir, encoding: "utf8" });
    fs.writeFileSync(path.join(e.seed, "README.md"), "# theirs\n");
    sh(e.seed, "commit", "--quiet", "-am", "theirs");
    sh(e.seed, "push", "--quiet", "origin", "HEAD:main");
    await expect(e.run("gitea_sync_branch", { repo: "notes" })).rejects.toThrow(/README\.md.*Nothing was changed/s);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: e.dir, encoding: "utf8" })).toBe(before);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: e.dir, encoding: "utf8" })).toBe("");
  });
});

describe("diverged branches", () => {
  it("refuses before switching, so the checkout stays where it was", async () => {
    const e = setup({ repoRules: { "alice/notes": "direct-push" } });
    await e.run("gitea_checkout", { repo: "notes", branch: "main" });
    await e.run("gitea_write_file", { repo: "notes", path: "local.md", content: "local" });
    await e.run("gitea_commit", { repo: "notes", message: "local only" });
    fs.writeFileSync(path.join(e.seed, "remote.md"), "remote");
    sh(e.seed, "add", ".");
    sh(e.seed, "commit", "--quiet", "-m", "remote only");
    sh(e.seed, "push", "--quiet", "origin", "HEAD:main");
    await e.run("gitea_checkout", { repo: "notes", branch: "work" });
    await expect(e.run("gitea_checkout", { repo: "notes", branch: "main" })).rejects.toThrow(/diverged.*still on openclaw\/work/s);
    expect(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: e.dir, encoding: "utf8" }).trim()).toBe("openclaw/work");
  });

  it("still switches to a local branch that is only ahead or only behind", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "ahead" });
    await e.run("gitea_write_file", { repo: "notes", path: "a.md", content: "a" });
    await e.run("gitea_commit", { repo: "notes", message: "unpushed" });
    await e.run("gitea_checkout", { repo: "notes", branch: "other" });
    const r = await e.run("gitea_checkout", { repo: "notes", branch: "ahead" });
    expect(r.details.branch).toBe("openclaw/ahead");
  });
});

describe("gitea_copy_in", () => {
  it("copies workspace files into the checkout", async () => {
    const e = setup();
    fs.mkdirSync(path.join(e.ws, "scripts"));
    fs.writeFileSync(path.join(e.ws, "scripts", "a.sh"), "echo a\n");
    fs.writeFileSync(path.join(e.ws, "notes.md"), "n\n");
    await e.run("gitea_checkout", { repo: "notes", branch: "copy" });
    const r = await e.run("gitea_copy_in", { repo: "notes", from: e.ws, paths: ["scripts", "notes.md"], to: "ws" });
    expect(r.details.files).toEqual(["ws/scripts/a.sh", "ws/notes.md"]);
    expect(fs.readFileSync(path.join(e.dir, "ws", "scripts", "a.sh"), "utf8")).toBe("echo a\n");
  });

  it("refuses secrets, the token file and folders outside the workspaces", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "copy2" });
    fs.writeFileSync(path.join(e.ws, ".env"), "X=1\n");
    fs.writeFileSync(path.join(e.ws, "openclaw.json"), "{}\n");
    fs.writeFileSync(path.join(e.ws, "ok.md"), "ok\n");
    await expect(e.run("gitea_copy_in", { repo: "notes", from: e.ws, paths: ["ok.md", ".env"] })).rejects.toThrow(/\.env.*nothing was copied|nothing was copied[\s\S]*\.env/i);
    await expect(e.run("gitea_copy_in", { repo: "notes", from: e.ws, paths: ["openclaw.json"] })).rejects.toThrow(/credentials/);
    expect(fs.existsSync(path.join(e.dir, "ok.md"))).toBe(false);
    await expect(e.run("gitea_copy_in", { repo: "notes", from: e.tmp, paths: ["token"] })).rejects.toThrow(/isn't an agent workspace/);
    await expect(e.run("gitea_copy_in", { repo: "notes", from: e.ws, paths: ["../token"] })).rejects.toThrow(/outside/);
  });
});

describe("automated runs", () => {
  it("knows automated triggers", () => {
    expect(isAutomated(CRON)).toBe(true);
    expect(isAutomated({ trigger: "heartbeat" })).toBe(true);
    expect(isAutomated(USER)).toBe(false);
    expect(isAutomated({ trigger: "" })).toBe(false);
  });

  it("never creates repos, pushes a default branch or closes others' PRs", async () => {
    const e = setup({ repoRules: { "alice/notes": "direct-push" } });
    expect(await decide("gitea_create_repo", { name: "x" }, e.cfg, e.api, CRON)).toMatchObject({ kind: "block" });
    await e.run("gitea_checkout", { repo: "notes", branch: "main" });
    expect(await decide("gitea_push", { repo: "notes" }, e.cfg, e.api, CRON)).toMatchObject({ kind: "block", reason: /never push to main/ });
    expect(await decide("gitea_update_pr", { repo: "notes", number: 7, close: true }, e.cfg, e.api, CRON)).toMatchObject({ kind: "block" });
    expect((await decide("gitea_checkout", { repo: "notes", branch: "w" }, e.cfg, e.api, CRON)).kind).toBe("allow");
  });

  it("can be switched off", async () => {
    const e = setup({ automation: "off" });
    expect(await decide("gitea_commit", { repo: "notes", message: "m" }, e.cfg, e.api, CRON)).toMatchObject({ kind: "block" });
    expect((await decide("gitea_read_file", { repo: "notes", path: "README.md" }, e.cfg, e.api, CRON)).kind).toBe("allow");
    expect((await decide("gitea_commit", { repo: "notes", message: "m" }, e.cfg, e.api, USER)).kind).toBe("allow");
  });

  it("enforces the daily caps per agent", async () => {
    const e = setup({ dailyCaps: { prs: 2, issues: 1, comments: 1 } });
    const entry = { agent: "reporter", trigger: "cron", session: "s", tool: "gitea_open_pr", repo: "alice/notes", ok: true, result: "Opened" };
    logAction(e.cfg, entry);
    logAction(e.cfg, { ...entry, ok: false });
    logAction(e.cfg, { ...entry, agent: "other" });
    logAction(e.cfg, { ...entry, trigger: "user" });
    expect(automatedCountToday(e.cfg, CRON, "gitea_open_pr")).toBe(1);
    expect((await decide("gitea_open_pr", { repo: "notes" }, e.cfg, e.api, CRON)).kind).toBe("allow");
    logAction(e.cfg, entry);
    expect(await decide("gitea_open_pr", { repo: "notes" }, e.cfg, e.api, CRON)).toMatchObject({ kind: "block", reason: /Daily limit/ });
    expect((await decide("gitea_open_pr", { repo: "notes" }, e.cfg, e.api, USER)).kind).toBe("allow");
    const yesterday = new Date(Date.now() + 24 * 3600_000);
    expect(automatedCountToday(e.cfg, CRON, "gitea_open_pr", yesterday)).toBe(0);
  });
});

describe("approval card", () => {
  it("lists the commits to be pushed and carries the timeout", async () => {
    const e = setup({ repoRules: { "alice/notes": "direct-push" }, approvalTimeoutMs: 300_000 });
    await e.run("gitea_checkout", { repo: "notes", branch: "main" });
    await e.run("gitea_write_file", { repo: "notes", path: "a.md", content: "a" });
    await e.run("gitea_commit", { repo: "notes", message: "Add a list of things" });
    const d: any = await decide("gitea_push", { repo: "notes" }, e.cfg, e.api, USER);
    expect(d.kind).toBe("approve");
    expect(d.request.description).toMatch(/Commits \(1\):\n- [0-9a-f]{7,} Add a list of things/);
    expect(d.request.timeoutMs).toBe(300_000);
  });
});

describe("action log", () => {
  it("logs write actions without contents or the token", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "log" }, CRON);
    await e.run("gitea_write_file", { repo: "notes", path: "a.md", content: "SECRET-CONTENT-123" }, CRON);
    await expect(e.run("gitea_commit", { repo: "notes", message: "x", paths: ["nope.md"] }, CRON)).rejects.toThrow();
    await e.run("gitea_read_file", { repo: "notes", path: "README.md" }).catch(() => undefined);
    const text = fs.readFileSync(logPath(e.cfg), "utf8");
    expect(text).not.toContain("SECRET-CONTENT-123");
    expect(text).not.toContain(TOKEN);
    const entries = todaysActions(e.cfg);
    expect(entries.map((x) => [x.tool, x.ok])).toEqual([
      ["gitea_checkout", true],
      ["gitea_write_file", true],
      ["gitea_commit", false],
    ]);
    expect(entries[0]).toMatchObject({ agent: "reporter", trigger: "cron", session: "s-2", repo: "alice/notes", ref: "openclaw/log" });
  });

  it("redacts the token if a message carries it", () => {
    const e = setup();
    logAction(e.cfg, { agent: "a", trigger: "user", session: "", tool: "gitea_comment", repo: "r", ok: false, result: `bad ${TOKEN}` }, [TOKEN]);
    expect(fs.readFileSync(logPath(e.cfg), "utf8")).toContain("bad <token>");
  });

  it("doctor's checkout check finds unpushed and uncommitted work", async () => {
    const e = setup();
    await e.run("gitea_checkout", { repo: "notes", branch: "left" });
    expect(await checkoutStates(e.cfg)).toEqual([]);
    await e.run("gitea_write_file", { repo: "notes", path: "a.md", content: "a" });
    await e.run("gitea_commit", { repo: "notes", message: "a" });
    fs.writeFileSync(path.join(e.dir, "b.md"), "b");
    expect(await checkoutStates(e.cfg)).toMatchObject([{ repo: "alice/notes", branch: "openclaw/left", unpushed: 1, dirty: 1 }]);
  });
});

describe("reviews in gitea_view_pr", () => {
  it("shows submitted reviews and their line comments", async () => {
    const e = setup();
    const r = await e.run("gitea_view_pr", { repo: "notes", number: 7 });
    const text = r.content[0].text;
    expect(text).toContain("reviews (1):");
    expect(text).toContain("dave REQUEST_CHANGES: Please fix the path");
    expect(text).toContain("docs/a.md:3: typo here");
    expect(text).not.toContain("draft");
  });
});

describe("shell guard hosts", () => {
  const cfg = parseConfig({
    baseUrl: "https://git.example.com",
    owner: "alice",
    tokenFile: "/opt/secrets/gitea.env",
    sshHost: "10.0.0.21",
    authorName: "Bot",
    authorEmail: "bot@example.com",
    guardExtraHosts: ["Backend.Example.net"],
  });

  it("guards the configured names and extra hosts, and doesn't resolve names to shared proxy addresses", () => {
    expect(guardHosts(cfg)).toEqual(["git.example.com", "10.0.0.21", "backend.example.net"]);
    expect(inspectText("curl -k https://10.0.0.21:3000/api/v1/version", cfg)?.rule).toBe("host");
    expect(inspectText("curl https://backend.example.net/", cfg)?.rule).toBe("host");
    expect(inspectText("curl https://10.0.0.210/", cfg)).toBeNull();
    // The proxy's own address (shared with other sites) is not guarded.
    expect(inspectText("curl -k https://10.0.0.160/", cfg)).toBeNull();
  });
});

describe("PR offers", () => {
  it("reads owner/repo from remote URLs on the server only", () => {
    const hosts = ["git.example.com", "10.0.0.7"];
    expect(repoFromRemote("ssh://git@git.example.com:2222/alice/notes.git", hosts)).toBe("alice/notes");
    expect(repoFromRemote("git@git.example.com:alice/notes.git", hosts)).toBe("alice/notes");
    expect(repoFromRemote("https://10.0.0.7/alice/notes", hosts)).toBe("alice/notes");
    expect(repoFromRemote("https://github.com/alice/notes.git", hosts)).toBeNull();
  });

  it("finds the files of write, edit and apply_patch calls", () => {
    expect(changedPaths("write", { path: "notes/a.md" }, "/ws")).toEqual(["/ws/notes/a.md"]);
    expect(changedPaths("edit", { file_path: "/abs/b.md" }, "/ws")).toEqual(["/abs/b.md"]);
    const patch = "*** Begin Patch\n*** Update File: x.md\n@@\n-a\n+b\n*** Add File: /abs/y.md\n+y\n*** End Patch";
    expect(changedPaths("apply_patch", { input: patch }, "/ws")).toEqual(["/ws/x.md", "/abs/y.md"]);
    expect(changedPaths("read", { path: "x" }, "/ws")).toEqual([]);
  });

  it("offers files in a clone of a Gitea repo once", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "offer-"));
    const clone = path.join(tmp, "clone");
    fs.mkdirSync(clone);
    sh(clone, "init", "--quiet");
    sh(clone, "remote", "add", "origin", "ssh://git@git.example.com/alice/notes.git");
    const other = path.join(tmp, "other");
    fs.mkdirSync(other);
    sh(other, "init", "--quiet");
    sh(other, "remote", "add", "origin", "https://github.com/x/y.git");
    const cfg = parseConfig({ baseUrl: "https://git.example.com", owner: "alice", tokenFile: "/t", sshHost: "git.example.com", authorName: "B", authorEmail: "b@e", workdir: path.join(tmp, "work"), offerSkipRepos: ["Alice/Workspace"] });
    const t = new OfferTracker(() => cfg);
    t.noteCheckout("k", "alice/workspace", ["memory.md"]);
    fs.writeFileSync(path.join(clone, "a.md"), "a");
    fs.writeFileSync(path.join(other, "b.md"), "b");
    await t.noteFiles("k", [path.join(clone, "a.md"), path.join(other, "b.md"), path.join(tmp, "loose.md")]);
    t.noteCheckout("k", "alice/other", ["c.md"]);
    t.noteCheckout("k", "alice/done", []);
    t.clear("k", "alice/done");
    const work = t.take("k");
    expect(work.map((w) => [w.repo, w.checkout, w.files])).toEqual([
      ["alice/notes", false, ["a.md"]],
      ["alice/other", true, ["c.md"]],
    ]);
    expect(t.take("k")).toEqual([]);
    expect(offerNote(work, false)).toMatch(/Ask the owner once/);
    expect(offerNote(work, true)).toMatch(/automated run, so don't ask/);
  });
});

describe("run context", () => {
  it("remembers hook context by call and by run", () => {
    const r = new RunContexts();
    r.note({ agentId: "a", trigger: "cron", sessionId: "s", sessionKey: "k", runId: "r1" }, undefined, "r1");
    r.note({ agentId: "a", sessionKey: "k" }, "call-1", "r1");
    expect(r.resolve("call-1")).toMatchObject({ agentId: "a", trigger: "cron", sessionId: "s" });
    expect(r.resolve("unknown", { runId: "r1" }).trigger).toBe("cron");
    expect(r.resolve("unknown", { agentId: "b" })).toMatchObject({ agentId: "b", trigger: "user" });
    expect(trailers({ agentId: "", trigger: "user", sessionId: "", sessionKey: "" })).toEqual(["Agent-Trigger: user"]);
  });
});

describe("hooks", () => {
  function load(extra: Record<string, unknown> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook3-"));
    const tokenFile = path.join(dir, "gitea.env");
    fs.writeFileSync(tokenFile, `GITEA_TOKEN=${TOKEN}\n`, { mode: 0o600 });
    const config = {
      baseUrl: "https://git.example.com",
      owner: "alice",
      tokenFile,
      sshHost: "git.example.com",
      authorName: "Bot",
      authorEmail: "bot@example.com",
      workdir: path.join(dir, "work"),
      ...extra,
    };
    const hooks: Record<string, (e: any, c: any) => any> = {};
    const factories: any[] = [];
    const api = {
      pluginConfig: config,
      runtime: { config: { current: () => ({ plugins: { entries: { gitea: { config } } } }) } },
      registerTool: (f: any) => factories.push(f),
      registerCli: () => {},
      on: (name: string, fn: any) => (hooks[name] = fn),
    };
    (entry as any).register(api);
    return { hooks, factories };
  }

  it("registers each tool as a factory that builds a named tool", () => {
    const { factories } = load();
    const t = factories[0]({ agentId: "a" });
    expect(t.name).toBe("gitea_status");
    expect(typeof t.execute).toBe("function");
  });

  it("asks with the timeout in ask mode, and blocks instead in automated runs", async () => {
    const { hooks } = load({ shellGuard: "ask", approvalTimeoutMs: 120_000 });
    const ev = { toolName: "exec", params: { command: "curl https://git.example.com/api/v1/user" } };
    const asked = await hooks.before_tool_call(ev, { agentId: "a", trigger: "user" });
    expect(asked.requireApproval.timeoutMs).toBe(120_000);
    const blocked = await hooks.before_tool_call(ev, { agentId: "a", trigger: "cron" });
    expect(blocked.block).toBe(true);
  });

  it("adds the automated-run note and pending offers to the next prompt", async () => {
    const { hooks } = load({ docsOffer: "off" });
    expect(await hooks.before_prompt_build({}, { trigger: "user", sessionKey: "k" })).toBeUndefined();
    const auto = await hooks.before_prompt_build({}, { trigger: "cron", sessionKey: "k2", toolNames: ["gitea_status"] });
    expect(auto.prependContext).toMatch(/Automated run/);
    expect(await hooks.before_prompt_build({}, { trigger: "cron", sessionKey: "k2", toolNames: ["read"] })).toBeUndefined();
    await hooks.after_tool_call(
      { toolName: "gitea_commit", params: { repo: "notes" }, result: { details: { files: ["a.md"] } } },
      { sessionKey: "k3", agentId: "a" },
    );
    const next = await hooks.before_prompt_build({}, { trigger: "user", sessionKey: "k3" });
    expect(next.prependContext).toMatch(/alice\/notes, in the plugin's checkout.*a\.md/s);
    expect(await hooks.before_prompt_build({}, { trigger: "user", sessionKey: "k3" })).toBeUndefined();
  });

  it("stays quiet when offers are off", async () => {
    const { hooks } = load({ offerPrs: "off", docsOffer: "off" });
    await hooks.after_tool_call({ toolName: "gitea_commit", params: { repo: "notes" }, result: {} }, { sessionKey: "k", agentId: "a" });
    expect(await hooks.before_prompt_build({}, { trigger: "user", sessionKey: "k" })).toBeUndefined();
  });
});
