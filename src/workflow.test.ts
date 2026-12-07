import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { GiteaApi } from "./api.js";
import { type GiteaConfig, parseConfig } from "./config.js";
import { decide } from "./policy.js";
import { TOOL_NAMES, buildTools } from "./tools.js";

const TOKEN = "tok_0123456789abcdef0123";

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

interface Call {
  method: string;
  path: string;
  body?: any;
}

function setup(rules: Record<string, "pr-only" | "direct-push"> = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gitea-wf-"));
  // a "server" bare repo alice/notes with one commit on main
  const bare = path.join(tmp, "remotes", "alice", "notes.git");
  fs.mkdirSync(bare, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare]);
  const seed = path.join(tmp, "seed");
  execFileSync("git", ["clone", "--quiet", bare, seed]);
  fs.writeFileSync(path.join(seed, "README.md"), "# notes\n");
  sh(seed, "add", ".");
  sh(seed, "commit", "--quiet", "-m", "init");
  sh(seed, "push", "--quiet", "origin", "HEAD:main");

  const tokenFile = path.join(tmp, "token");
  fs.writeFileSync(tokenFile, TOKEN + "\n", { mode: 0o600 });
  const cfg: GiteaConfig = parseConfig({
    baseUrl: "https://g.example",
    owner: "alice",
    tokenFile,
    remoteTemplate: `file://${tmp}/remotes/{owner}/{repo}.git`,
    authorName: "OpenClaw",
    authorEmail: "openclaw@example.com",
    workdir: path.join(tmp, "work"),
    repoRules: rules,
  });

  const calls: Call[] = [];
  const prs: Record<number, any> = {
    7: { number: 7, title: "someone else's", head: { ref: "feature/x" } },
    8: { number: 8, title: "on a prefixed branch", head: { ref: "openclaw/someone-elses" } },
  };
  const fake: typeof fetch = (async (url: any, init: any) => {
    const p = String(url).replace("https://g.example/api/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: p, body });
    const json = (o: any, status = 200) => new Response(JSON.stringify(o), { status });
    if (method === "GET" && p === "/repos/alice/notes")
      return json({ full_name: "alice/notes", default_branch: "main", html_url: "https://g.example/alice/notes", private: true });
    if (method === "POST" && p === "/repos/alice/notes/pulls")
      return json({ number: 12, title: body.title, html_url: "https://g.example/alice/notes/pulls/12" }, 201);
    const m = p.match(/^\/repos\/alice\/notes\/pulls\/(\d+)$/);
    if (method === "GET" && m) {
      const n = Number(m[1]);
      return prs[n] ? json(prs[n]) : json({ message: "not found" }, 404);
    }
    return json({ message: "unexpected" }, 500);
  }) as any;

  const api = new GiteaApi(cfg, TOKEN, fake);
  const tools = Object.fromEntries(
    buildTools({ config: () => cfg, api: () => api, token: () => TOKEN }).map((t) => [t.name, t]),
  );
  const run = (name: string, params: any) => tools[name].execute("call", params);
  return { tmp, bare, cfg, api, calls, run };
}

describe("tool catalog", () => {
  it("matches the manifest and has no merge or delete tool", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const manifest = JSON.parse(fs.readFileSync(path.join(here, "..", "openclaw.plugin.json"), "utf8"));
    const built = buildTools({ config: () => ({}) as any, api: () => ({}) as any, token: () => "" }).map((t) => t.name);
    expect(built).toEqual([...TOOL_NAMES]);
    expect(manifest.contracts.tools).toEqual([...TOOL_NAMES]);
    expect(built.filter((n) => /merge|delete/.test(n))).toEqual([]);
  });
});

describe("branch → commit → push → PR", () => {
  let env: ReturnType<typeof setup>;
  beforeEach(() => {
    env = setup();
  });

  it("does the whole cycle on a prefixed branch", async () => {
    const co = await env.run("gitea_checkout", { repo: "notes", branch: "add-list" });
    expect(co.details.branch).toBe("openclaw/add-list");
    await env.run("gitea_write_file", { repo: "notes", path: "lists/todo.md", content: "- one\n" });
    const c = await env.run("gitea_commit", { repo: "notes", message: "Add a todo list" });
    expect(c.details.files).toEqual(["lists/todo.md"]);
    await env.run("gitea_push", { repo: "notes" });
    const heads = execFileSync("git", ["ls-remote", "--heads", env.bare], { encoding: "utf8" });
    expect(heads).toContain("refs/heads/openclaw/add-list");
    expect(heads).toMatch(/refs\/heads\/main/);

    const author = execFileSync("git", ["--git-dir", env.bare, "log", "-1", "--format=%an <%ae>", "openclaw/add-list"], {
      encoding: "utf8",
    }).trim();
    expect(author).toBe("OpenClaw <openclaw@example.com>");

    const pr = await env.run("gitea_open_pr", { repo: "notes", title: "Add list", body: "Why: testing." });
    expect(pr.details.number).toBe(12);
    const post = env.calls.find((x) => x.method === "POST");
    expect(post?.body.head).toBe("openclaw/add-list");
    expect(post?.body.base).toBe("main");
    expect(post?.body.body).toContain("Opened by an OpenClaw agent");
  });

  it("won't open a PR before the commits are pushed", async () => {
    await env.run("gitea_checkout", { repo: "notes", branch: "x" });
    await env.run("gitea_write_file", { repo: "notes", path: "a.md", content: "a" });
    await env.run("gitea_commit", { repo: "notes", message: "a" });
    await expect(env.run("gitea_open_pr", { repo: "notes", title: "t", body: "b" })).rejects.toThrow(/push/);
  });

  it("refuses the default branch of a pr-only repo", async () => {
    await expect(env.run("gitea_checkout", { repo: "notes", branch: "main" })).rejects.toThrow(/pr-only/);
  });

  it("refuses to push main of a pr-only repo even if checked out by hand", async () => {
    await env.run("gitea_checkout", { repo: "notes", branch: "x" });
    const dir = path.join(env.cfg.workdir, "alice", "notes");
    execFileSync("git", ["checkout", "--quiet", "main"], { cwd: dir });
    await expect(env.run("gitea_push", { repo: "notes" })).rejects.toThrow(/pr-only/);
    const d = await decide("gitea_push", { repo: "notes" }, env.cfg, env.api);
    expect(d.kind).toBe("block");
  });

  it("refuses secret files and the token, and commits nothing", async () => {
    await env.run("gitea_checkout", { repo: "notes", branch: "s" });
    await env.run("gitea_write_file", { repo: "notes", path: ".env", content: "X=1\n" });
    await expect(env.run("gitea_commit", { repo: "notes", message: "oops" })).rejects.toThrow(/secrets/);
    fs.rmSync(path.join(env.cfg.workdir, "alice", "notes", ".env"));
    await env.run("gitea_write_file", { repo: "notes", path: "n.md", content: `token is ${TOKEN}\n` });
    await expect(env.run("gitea_commit", { repo: "notes", message: "oops" })).rejects.toThrow(/Gitea token/);
    const dir = path.join(env.cfg.workdir, "alice", "notes");
    const count = execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    expect(count).toBe("1");
    expect(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: dir, encoding: "utf8" })).toBe("");
  });

  it("refuses writes outside the repo", async () => {
    await env.run("gitea_checkout", { repo: "notes", branch: "p" });
    await expect(env.run("gitea_write_file", { repo: "notes", path: "../../evil", content: "x" })).rejects.toThrow(
      /outside/,
    );
  });

  it("keeps uncommitted work from being lost when switching branches", async () => {
    await env.run("gitea_checkout", { repo: "notes", branch: "one" });
    await env.run("gitea_write_file", { repo: "notes", path: "w.md", content: "work" });
    await expect(env.run("gitea_checkout", { repo: "notes", branch: "two" })).rejects.toThrow(/uncommitted/);
  });

  it("continues an existing branch instead of resetting it", async () => {
    await env.run("gitea_checkout", { repo: "notes", branch: "cont" });
    await env.run("gitea_write_file", { repo: "notes", path: "a.md", content: "1" });
    await env.run("gitea_commit", { repo: "notes", message: "first" });
    await env.run("gitea_push", { repo: "notes" });
    const again = await env.run("gitea_checkout", { repo: "notes", branch: "cont" });
    expect(again.details.created).toBe(false);
    const dir = path.join(env.cfg.workdir, "alice", "notes");
    expect(fs.readFileSync(path.join(dir, "a.md"), "utf8")).toBe("1");
  });
});

describe("approval rules", () => {
  it("asks before creating a repo", async () => {
    const env = setup();
    const d = await decide("gitea_create_repo", { name: "new" }, env.cfg, env.api);
    expect(d.kind).toBe("approve");
  });

  it("asks before pushing main of a direct-push repo", async () => {
    const env = setup({ "alice/notes": "direct-push" });
    await env.run("gitea_checkout", { repo: "notes", branch: "main" });
    const d = await decide("gitea_push", { repo: "notes" }, env.cfg, env.api);
    expect(d.kind).toBe("approve");
  });

  it("lets a work branch push without asking", async () => {
    const env = setup();
    await env.run("gitea_checkout", { repo: "notes", branch: "w" });
    expect((await decide("gitea_push", { repo: "notes" }, env.cfg, env.api)).kind).toBe("allow");
  });

  it("asks before closing a PR", async () => {
    const env = setup();
    expect((await decide("gitea_update_pr", { repo: "notes", number: 7, close: true }, env.cfg, env.api)).kind).toBe(
      "approve",
    );
    expect((await decide("gitea_update_pr", { repo: "notes", number: 7, title: "x" }, env.cfg, env.api)).kind).toBe(
      "allow",
    );
  });

  it("asks even when the PR's branch carries the agent branch prefix", async () => {
    const env = setup();
    const d = await decide("gitea_update_pr", { repo: "notes", number: 8, close: true }, env.cfg, env.api);
    expect(d.kind).toBe("approve");
  });

  it("doesn't touch read tools", async () => {
    const env = setup();
    expect((await decide("gitea_read_file", { repo: "notes", path: "README.md" }, env.cfg, env.api)).kind).toBe("allow");
  });
});
