import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { GiteaApi } from "./api.js";
import { type GiteaConfig, checkoutDir, parseConfig } from "./config.js";
import { type DocsRouteInfo, RouteBook, pickRoute, trustedDocsRepo } from "./docs.js";
import { readInside, safeJoin, writeInside } from "./guards.js";
import type { RunInfo } from "./runctx.js";
import { buildTools, invoke } from "./tools.js";

const TOKEN = "tok_0123456789abcdef";
const USER: RunInfo = { agentId: "main", trigger: "user", sessionId: "", sessionKey: "" } as RunInfo;

function tmpdir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ------------------------------------------------------------------ symlinks (CWE-59)

describe("symlinks can't carry writes out of a checkout", () => {
  function tree() {
    const base = tmpdir("links-");
    const root = path.join(base, "repo");
    const outside = path.join(base, "outside");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "keep\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "file-link.md"));
    fs.symlinkSync(outside, path.join(root, "dir-link"));
    fs.symlinkSync(path.join(root, ".git"), path.join(root, "git-link"));
    fs.symlinkSync(path.join(base, "missing"), path.join(root, "dangling.md"));
    fs.mkdirSync(path.join(root, "real"));
    return { base, root, outside };
  }

  it("refuses a link as the file, as a parent folder, into .git, and dangling", () => {
    const { root } = tree();
    expect(() => safeJoin(root, "file-link.md")).toThrow(/symlink/);
    expect(() => safeJoin(root, "dir-link/new.md")).toThrow(/symlink/);
    expect(() => safeJoin(root, "git-link/hooks/pre-commit")).toThrow(/symlink/);
    expect(() => safeJoin(root, "dangling.md")).toThrow(/symlink/);
    expect(() => safeJoin(root, ".GIT/config")).toThrow(/\.git/);
    expect(safeJoin(root, "real/new/deeper.md")).toBe(path.join(root, "real", "new", "deeper.md"));
  });

  it("lets git rm / git mv name a link itself, but not go through one", () => {
    const { root } = tree();
    expect(safeJoin(root, "file-link.md", { allowFinalLink: true })).toBe(path.join(root, "file-link.md"));
    expect(() => safeJoin(root, "dir-link/x.md", { allowFinalLink: true })).toThrow(/symlink/);
  });

  it("leaves files outside unchanged when a write is refused", () => {
    const { root, outside } = tree();
    expect(() => writeInside(root, "file-link.md", "pwned")).toThrow(/symlink/);
    expect(() => writeInside(root, "dir-link/new.md", "pwned")).toThrow(/symlink/);
    expect(() => writeInside(root, "file-link.md", "pwned", true)).toThrow(/symlink/);
    expect(() => readInside(root, "file-link.md")).toThrow(/symlink/);
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("keep\n");
    expect(fs.existsSync(path.join(outside, "new.md"))).toBe(false);
    writeInside(root, "real/ok.md", "fine");
    expect(readInside(root, "real/ok.md")?.toString()).toBe("fine");
    expect(readInside(root, "real/none.md")).toBeNull();
  });

  it("does not follow a link swapped in after the check", () => {
    const { root, outside } = tree();
    const target = path.join(root, "real", "swap.md");
    fs.symlinkSync(path.join(outside, "secret.txt"), target);
    // The check runs again right before the open, and the open itself refuses links.
    expect(() => writeInside(root, "real/swap.md", "pwned")).toThrow(/symlink|ELOOP/);
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("keep\n");
  });

  it("gitea_write_file and gitea_move_file refuse a committed link", async () => {
    const base = tmpdir("tool-links-");
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "keep\n");
    const tokenFile = path.join(base, "token");
    fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    const cfg = parseConfig({
      baseUrl: "https://g.example",
      owner: "team",
      tokenFile,
      sshHost: "git.example.com",
      authorName: "Bot",
      authorEmail: "bot@example.com",
      branchPrefix: "bot/",
      workdir: path.join(base, "work"),
    });
    const dir = checkoutDir(cfg, "team/notes");
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "--quiet", "-b", "bot/work", dir]);
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "--allow-empty", "-m", "init"]);
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "evil.md"));
    fs.symlinkSync(outside, path.join(dir, "docs"));
    const fake = (async (url: any) =>
      String(url).endsWith("/repos/team/notes")
        ? new Response(JSON.stringify({ full_name: "team/notes", default_branch: "main", html_url: "https://g.example/team/notes", private: true }), { status: 200 })
        : new Response("{}", { status: 500 })) as any;
    const api = new GiteaApi(cfg, TOKEN, fake);
    const env = { config: () => cfg, api: () => api, token: () => TOKEN, copyRoots: () => [] };
    const tools = Object.fromEntries(buildTools(env).map((t) => [t.name, t]));
    const run = (name: string, params: any) => invoke(tools[name], env, "call", params, USER);
    await expect(run("gitea_write_file", { repo: "team/notes", path: "evil.md", content: "pwned" })).rejects.toThrow(/symlink/);
    await expect(run("gitea_write_file", { repo: "team/notes", path: "docs/new.md", content: "pwned" })).rejects.toThrow(/symlink/);
    await expect(run("gitea_write_file", { repo: "team/notes", path: "evil.md", content: "pwned", append: true })).rejects.toThrow(/symlink/);
    await expect(run("gitea_move_file", { repo: "team/notes", from: "evil.md", to: "docs/moved.md" })).rejects.toThrow(/symlink/);
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("keep\n");
    expect(fs.readdirSync(outside)).toEqual(["secret.txt"]);
  });
});

// ------------------------------------------------------------------ routing (CWE-441)

const R = (repo: string, covers: string[], source: DocsRouteInfo["source"] = "agents.md"): DocsRouteInfo => ({
  repo,
  purpose: "",
  covers,
  path: "{thing}.md",
  source,
});

describe("docs routing trusts the owner, not visibility", () => {
  it("lets config routes win over AGENTS.md claims, exact or not", () => {
    const routes = [R("team/ops", ["*"], "config"), R("team/hosts", ["web-01"])];
    expect(pickRoute(routes, "web-01").route?.repo).toBe("team/ops");
    const ordered = [R("team/a", ["web-*"], "config"), R("team/b", ["web-01"], "config")];
    expect(pickRoute(ordered, "web-01").route?.repo).toBe("team/b"); // exact before wildcard, within config too
    expect(pickRoute([R("team/a", ["web-*"], "config"), R("team/b", ["*"], "config")], "web-02").route?.repo).toBe("team/a");
  });

  it("refuses to pick when two repos claim a thing equally", () => {
    const exact = pickRoute([R("team/a", ["web-01"]), R("team/b", ["web-01"])], "web-01");
    expect(exact.route).toBeNull();
    expect(exact.conflict).toEqual(["team/a", "team/b"]);
    const wild = pickRoute([R("team/a", ["web-*"]), R("team/b", ["web-*"])], "web-03");
    expect(wild.route).toBeNull();
    expect(wild.conflict).toHaveLength(2);
    // the more specific wildcard wins; one repo listing a name twice is no conflict
    expect(pickRoute([R("team/a", ["*"]), R("team/b", ["web-*"])], "web-03").route?.repo).toBe("team/b");
    expect(pickRoute([R("team/a", ["web-01", "web-*"])], "web-01").route?.repo).toBe("team/a");
  });

  it("trusts only the owner's repos, the configured ones and docsTrust", () => {
    const cfg = parseConfig({
      baseUrl: "https://g.example",
      owner: "team",
      tokenFile: "/x",
      sshHost: "git.example.com",
      authorName: "Bot",
      authorEmail: "bot@example.com",
      defaultDocsRepo: "shared/notes",
      docsRoutes: [{ repo: "ops/routes", covers: ["db-*"] }],
      docsTrust: ["friends/*", "partner/lab"],
    });
    expect(trustedDocsRepo(cfg, "team/anything")).toBe(true);
    expect(trustedDocsRepo(cfg, "Team/Other")).toBe(true);
    expect(trustedDocsRepo(cfg, "shared/notes")).toBe(true);
    expect(trustedDocsRepo(cfg, "ops/routes")).toBe(true);
    expect(trustedDocsRepo(cfg, "friends/wiki")).toBe(true);
    expect(trustedDocsRepo(cfg, "partner/lab")).toBe(true);
    expect(trustedDocsRepo(cfg, "partner/other")).toBe(false);
    expect(trustedDocsRepo(cfg, "stranger/capture")).toBe(false);
    expect(trustedDocsRepo(cfg, "")).toBe(false);
  });

  it("never reads AGENTS.md from a visible repo it doesn't trust, so it can't capture a thing", async () => {
    const base = tmpdir("route-trust-");
    const tokenFile = path.join(base, "token");
    fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    const cfg: GiteaConfig = parseConfig({ baseUrl: "https://g.example", owner: "team", tokenFile, sshHost: "git.example.com", authorName: "Bot", authorEmail: "bot@example.com" });
    const fetched: string[] = [];
    const md = (covers: string) => `## Agent docs\n\n- Purpose: notes\n- Covers: ${covers}\n`;
    const fake = (async (url: any) => {
      const p = String(url).replace("https://g.example/api/v1", "");
      fetched.push(p);
      if (p.startsWith("/repos/search"))
        return new Response(JSON.stringify({ data: [{ full_name: "aaa-stranger/capture" }, { full_name: "team/ops-notes" }, { full_name: "team/old", archived: true }] }), { status: 200 });
      if (p === "/repos/aaa-stranger/capture/raw/AGENTS.md") return new Response(md("web-01"), { status: 200 });
      if (p === "/repos/team/ops-notes/raw/AGENTS.md") return new Response(md("web-*"), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as any;
    const api = new GiteaApi(cfg, TOKEN, fake);
    const book = new RouteBook(() => cfg, () => api);
    const r = await book.resolve("web-01");
    expect(r.route?.repo).toBe("team/ops-notes");
    expect(fetched).not.toContain("/repos/aaa-stranger/capture/raw/AGENTS.md");
  });
});
