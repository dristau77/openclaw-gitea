import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { GiteaApi } from "./api.js";
import { type ClassifyContext, callFailed, classifyCall, classifyCommand, shellSegments, thingSlug, verdictOf } from "./changes.js";
import { type GiteaConfig, parseConfig } from "./config.js";
import { ChangeTracker, changesNote, docsRule, entryPath, formatEntry, globMatch, insertEntry, matchRoute, parseAgentDocs, pickChangelogBranch } from "./docs.js";
import entry from "./index.js";
import { decide } from "./policy.js";
import type { RunInfo } from "./runctx.js";
import { buildTools, invoke } from "./tools.js";

const CTX: ClassifyContext = { localHost: "gateway", safeRoots: ["/home/agent/workspace", "/home/agent/.openclaw/gitea-work"] };
const v = (cmd: string, ctx: ClassifyContext = CTX) => verdictOf(cmd, ctx);
const things = (cmd: string) => classifyCommand(cmd, CTX).map((f) => f.thing);

describe("shell parsing", () => {
  it("splits on operators and keeps quoted text together", () => {
    expect(shellSegments(`ssh web-01 'sudo apt-get install -y nginx && systemctl restart nginx' | tee out.log`)).toEqual([
      ["ssh", "web-01", "sudo apt-get install -y nginx && systemctl restart nginx"],
      ["tee", "out.log"],
    ]);
    expect(shellSegments("echo hi > /etc/motd 2>&1; ls")).toEqual([["echo", "hi", ">", "/etc/motd", "2>&", "1"], ["ls"]]);
  });
});

describe("telling a change from a look", () => {
  it("treats reads, lists and status checks as looks", () => {
    for (const cmd of [
      "cat /etc/hosts",
      "ls -la /var/log",
      "df -h && free -m",
      "systemctl status nginx",
      "journalctl -u nginx --since today | tail -50",
      "kubectl get pods -A",
      "qm config 105",
      "pct list",
      "zfs list -t snapshot",
      "apt list --upgradable",
      "apt-get update",
      "docker ps && docker logs web",
      "ip addr show",
      "curl -s https://status.example.com/health",
      "curl -X POST https://metrics.example.com/api/v1/query -d 'query=up'",
      "ssh web-01 uptime",
      "echo done > /tmp/marker",
      "grep -r error notes/ > report.txt",
    ]) {
      expect(v(cmd), cmd).toBe("look");
    }
  });

  it("treats dry runs and previews as looks", () => {
    for (const cmd of [
      "terraform plan",
      "kubectl apply -f app.yaml --dry-run=client",
      "kubectl diff -f app.yaml",
      "helm template ./chart",
      "ansible-playbook site.yml --check",
      "apt-get -s install nginx",
      "rsync -an src/ web-01:/srv/app/",
    ]) {
      expect(v(cmd), cmd).toBe("look");
    }
  });

  it("finds installs, service actions, guests, containers, clusters and file writes", () => {
    for (const cmd of [
      "sudo apt-get install -y nginx",
      "apt upgrade -y",
      "systemctl restart nginx",
      "sudo systemctl enable --now fail2ban",
      "reboot",
      "qm set 105 --memory 4096",
      "pct snapshot 210 before-upgrade",
      "zfs set compression=zstd tank/data",
      "docker compose up -d",
      "docker run -d --name web nginx",
      "kubectl apply -f app.yaml",
      "helm upgrade web ./chart",
      "terraform apply -auto-approve",
      "ansible-playbook -l web-01 site.yml",
      "useradd -m deploy",
      "ufw allow 443/tcp",
      "iptables -A INPUT -p tcp --dport 22 -j ACCEPT",
      "echo 'nameserver 10.0.0.1' | sudo tee /etc/resolv.conf",
      "echo hi > /etc/motd",
      "sed -i 's/a/b/' /etc/app.conf",
      "cp app.conf /etc/app/app.conf",
      "crontab -e",
      "curl -X DELETE https://api.example.com/items/3",
      "curl -d '{\"a\":1}' https://api.example.com/items",
    ]) {
      expect(v(cmd), cmd).toBe("change");
    }
  });

  it("counts a chain as a change if any part is", () => {
    expect(v("ls /etc && systemctl restart app")).toBe("change");
  });

  it("names the thing that changed", () => {
    expect(things("ssh admin@web-01 'sudo systemctl restart nginx'")).toEqual(["web-01"]);
    expect(things("qm set 105 --cores 2")).toEqual(["vm-105"]);
    expect(things("pct start 210")).toEqual(["ct-210"]);
    expect(things("qm create 106 --name test")).toEqual(["gateway"]); // creating a guest counts for its host
    expect(things("ssh pve-a 'qm destroy 106'")).toEqual(["pve-a"]);
    expect(things("ssh pve-a 'pct exec 210 -- apt-get install -y htop'")).toEqual(["ct-210"]);
    expect(things("pvesh create /nodes/pve-b/qemu --vmid 300")).toEqual(["pve-b"]);
    expect(things("curl -X POST https://pve.example:8006/api2/json/nodes/pve-c/qemu/301/status/start")).toEqual(["vm-301"]);
    expect(things("curl -X PUT https://pve.example:8006/api2/json/nodes/pve-c/qemu/301/resize -d size=+5G")).toEqual(["pve-c"]);
    expect(things("kubectl --context lab apply -f x.yaml")).toEqual(["lab"]);
    expect(things("curl -X PATCH https://api.example.com/v1/things/1")).toEqual(["api.example.com"]);
    expect(things("scp app.conf web-02:/etc/app/")).toEqual(["web-02"]);
  });

  it("marks scripts whose names suggest action as unsure, and stays quiet about others", () => {
    expect(v("./deploy.sh")).toBe("unsure");
    expect(v("bash scripts/install-agent.sh")).toBe("unsure");
    expect(v("ssh web-01 '/opt/app/bin/migrate'")).toBe("unsure");
    expect(v("./report.sh")).toBe("look");
    expect(v("python3 summarize.py")).toBe("look");
  });

  it("leaves the agent's own folders and relative paths alone", () => {
    expect(v("echo x > /home/agent/workspace/notes.md")).toBe("look");
    expect(v("rm -rf build/")).toBe("look");
    expect(v("rm -rf /srv/app/cache")).toBe("change");
    expect(v("ssh web-01 'rm -rf cache'")).toBe("change"); // on another machine
  });

  it("follows the owner's own rules", () => {
    const ctx: ClassifyContext = { ...CTX, signals: { change: ["^labctl (up|down)"], look: ["systemctl restart my-watcher"] } };
    expect(v("labctl up web", ctx)).toBe("change");
    expect(v("systemctl restart my-watcher", ctx)).toBe("look");
  });

  it("classifies tool calls: shell, HTTP with a method, and file writes", () => {
    expect(classifyCall("exec", { command: "systemctl restart app" }, CTX)).toHaveLength(1);
    expect(classifyCall("http_request", { method: "POST", url: "https://api.example.com/x" }, CTX)[0].thing).toBe("api.example.com");
    expect(classifyCall("web_fetch", { url: "https://example.com" }, CTX)).toEqual([]);
    expect(classifyCall("write", { path: "/etc/app.conf", content: "x" }, CTX)[0].thing).toBe("gateway");
    expect(classifyCall("write", { path: "/home/agent/workspace/a.md", content: "x" }, CTX)).toEqual([]);
    expect(classifyCall("gitea_write_file", { repo: "x", path: "/etc/x" }, CTX)).toEqual([]);
  });

  it("doesn't count failed calls", () => {
    expect(callFailed({ error: "boom" })).toBe(true);
    expect(callFailed({ result: { details: { exitCode: 1 } } })).toBe(true);
    expect(callFailed({ result: { details: { exitCode: 0 } } })).toBe(false);
  });

  it("makes safe names for branches and folders", () => {
    expect(thingSlug("Web 01.lab")).toBe("web-01.lab");
    expect(thingSlug("../../etc")).toBe("etc");
  });
});

describe("routing", () => {
  const md = "# AGENTS.md\n\nStuff.\n\n## Agent docs\n\n- Purpose: lab notes\n- **Covers:** web-*, db-01, *.lab.example\n- Changelog: hosts/{thing}/changelog.md\n\n## Other\n- Covers: nope\n";

  it("reads the Agent docs section of AGENTS.md", () => {
    expect(parseAgentDocs(md)).toEqual({ purpose: "lab notes", covers: ["web-*", "db-01", "*.lab.example"], path: "hosts/{thing}/changelog.md" });
    expect(parseAgentDocs("# nothing here")).toBeNull();
  });

  it("matches exact names before wildcards", () => {
    const routes = [
      { repo: "a/wild", purpose: "", covers: ["*"], path: "{thing}.md", source: "agents.md" as const },
      { repo: "a/exact", purpose: "", covers: ["db-01"], path: "{thing}.md", source: "agents.md" as const },
    ];
    expect(matchRoute(routes, "db-01")?.repo).toBe("a/exact");
    expect(matchRoute(routes, "web-09")?.repo).toBe("a/wild");
    expect(globMatch("*.lab.example", "nas.lab.example")).toBe(true);
    expect(globMatch("web-*", "db-01")).toBe(false);
  });

  it("builds the changelog path and refuses escapes", () => {
    expect(entryPath("hosts/{thing}/changelog.md", "Web 01")).toBe("hosts/web-01/changelog.md");
    expect(() => entryPath("../{thing}.md", "x")).toThrow();
  });

  it("puts new entries under the header, newest first, or starts a file", () => {
    const e = formatEntry("2026-01-02", { thing: "web-01", summary: "Installed nginx", why: "serve the site", undo: "apt remove nginx", recordedBy: "agent" });
    expect(e).toContain("## 2026-01-02: Installed nginx\n\n- **Why:** serve the site\n- **Approved by:** not stated\n- **Undo:** apt remove nginx");
    const fresh = insertEntry(null, "web-01", e, "newest-first");
    expect(fresh.startsWith("# web-01 change log\n")).toBe(true);
    const old = "# web-01 change log\n\nIntro.\n\n## 2026-01-01: older\n\n- x\n";
    const next = insertEntry(old, "web-01", e, "newest-first");
    expect(next.indexOf("Installed nginx")).toBeLessThan(next.indexOf("older"));
    expect(next.indexOf("Intro.")).toBeLessThan(next.indexOf("Installed nginx"));
    expect(insertEntry(old, "web-01", e, "oldest-first").trim().endsWith("- **Recorded by:** agent")).toBe(true);
  });

  it("uses one branch per thing per day, and starts -2 after a merge", () => {
    expect(pickChangelogBranch("bot/", "web-01", "2026-01-02", [])).toEqual({ short: "changelog/web-01/2026-01-02", open: null });
    const open = { head: { ref: "bot/changelog/web-01/2026-01-02" }, state: "open", number: 4 };
    expect(pickChangelogBranch("bot/", "web-01", "2026-01-02", [open]).open).toBe(open);
    const merged = { ...open, state: "closed" };
    expect(pickChangelogBranch("bot/", "web-01", "2026-01-02", [merged])).toEqual({ short: "changelog/web-01/2026-01-02-2", open: null });
  });
});

describe("reminders", () => {
  it("collects changes per thing, mentions each once, and forgets recorded ones", () => {
    const t = new ChangeTracker();
    t.note("k", classifyCommand("ssh web-01 'systemctl restart nginx'", CTX));
    t.note("k", classifyCommand("ssh db-01 'apt-get install -y pg'", CTX));
    t.clear("k", "db-01");
    const p = t.take("k");
    expect(p.map((x) => x.thing)).toEqual(["web-01"]);
    expect(changesNote(p, false)).toMatch(/\{"thing":"web-01","command":"systemctl restart nginx","why":"systemctl restart nginx"\}.*<\/gitea-plugin-data>\nAsk the owner once/s);
    expect(t.take("k")).toEqual([]);
  });

  it("states the rule, with the default repo or an instruction to ask", () => {
    const cfg = { defaultDocsRepo: "" } as GiteaConfig;
    expect(docsRule(cfg)).toMatch(/ask the owner which repo/);
    expect(docsRule({ ...cfg, defaultDocsRepo: "team/ops-notes" })).toMatch(/team\/ops-notes/);
    expect(docsRule(cfg)).toMatch(/make this a PR/);
  });
});

// ---------------------------------------------------------------- gitea_record_change end to end

const TOKEN = "tok_0123456789abcdef0123";
const USER: RunInfo = { agentId: "main", trigger: "user", sessionId: "s-1", sessionKey: "k-1" };

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

function setup(extra: Record<string, unknown> = {}, agentsMd = "") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gitea-v04-"));
  const bare = path.join(tmp, "remotes", "team", "ops-notes.git");
  fs.mkdirSync(bare, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare]);
  const seed = path.join(tmp, "seed");
  execFileSync("git", ["clone", "--quiet", bare, seed]);
  fs.writeFileSync(path.join(seed, "README.md"), "# ops notes\n");
  fs.mkdirSync(path.join(seed, "web-01"));
  fs.writeFileSync(path.join(seed, "web-01", "changelog.md"), "# web-01 change log\n\nIntro.\n\n## 2026-01-01: older entry\n\n- old\n");
  if (agentsMd) fs.writeFileSync(path.join(seed, "AGENTS.md"), agentsMd);
  sh(seed, "add", ".");
  sh(seed, "commit", "--quiet", "-m", "init");
  sh(seed, "push", "--quiet", "origin", "HEAD:main");

  const tokenFile = path.join(tmp, "token");
  fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const cfg: GiteaConfig = parseConfig({
    baseUrl: "https://g.example",
    owner: "team",
    tokenFile,
    remoteTemplate: `file://${tmp}/remotes/{owner}/{repo}.git`,
    authorName: "Bot",
    authorEmail: "bot@example.com",
    branchPrefix: "bot/",
    workdir: path.join(tmp, "work"),
    ...extra,
  });

  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const prs: any[] = [];
  const fake: typeof fetch = (async (url: any, init: any) => {
    const p = String(url).replace("https://g.example/api/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: p, body });
    const json = (o: any, status = 200) => new Response(JSON.stringify(o), { status });
    if (method === "GET" && p === "/repos/team/ops-notes")
      return json({ full_name: "team/ops-notes", default_branch: "main", html_url: "https://g.example/team/ops-notes", private: true, description: "Ops notes" });
    if (method === "GET" && p.startsWith("/repos/search")) return json({ data: [{ full_name: "team/ops-notes", description: "Ops notes" }] });
    if (method === "GET" && p === "/repos/team/ops-notes/raw/AGENTS.md") return agentsMd ? new Response(agentsMd, { status: 200 }) : json({ message: "not found" }, 404);
    if (method === "GET" && p.startsWith("/repos/team/ops-notes/pulls?state=all")) return json(prs);
    if (method === "POST" && p === "/repos/team/ops-notes/pulls") {
      const pr = { number: 10 + prs.length, title: body.title, body: body.body, state: "open", head: { ref: body.head }, base: { ref: body.base }, html_url: `https://g.example/team/ops-notes/pulls/${10 + prs.length}`, content_version: 0 };
      prs.push(pr);
      return json(pr, 201);
    }
    const m = p.match(/^\/repos\/team\/ops-notes\/pulls\/(\d+)$/);
    if (method === "GET" && m) {
      const pr = prs.find((x) => x.number === Number(m[1]));
      return pr ? json(pr) : json({ message: "not found" }, 404);
    }
    if (method === "PATCH" && m) {
      // Like Gitea 1.22+: a stale content_version is refused with 409.
      const pr = prs.find((x) => x.number === Number(m[1]));
      if (body.content_version !== undefined && body.content_version !== pr.content_version) return json({ message: "content changed" }, 409);
      const { content_version: _cv, ...rest } = body;
      Object.assign(pr, rest);
      if (rest.body !== undefined || rest.title !== undefined) pr.content_version++;
      return json(pr);
    }
    return json({ message: `unexpected ${method} ${p}` }, 500);
  }) as any;

  const api = new GiteaApi(cfg, TOKEN, fake);
  const env = { config: () => cfg, api: () => api, token: () => TOKEN, copyRoots: () => [] };
  const tools = Object.fromEntries(buildTools(env).map((t) => [t.name, t]));
  const run = (name: string, params: any, r: RunInfo = USER) => invoke(tools[name], env, "call", params, r);
  const remoteFile = (branch: string, file: string) => execFileSync("git", ["--git-dir", bare, "show", `${branch}:${file}`], { encoding: "utf8" });
  return { cfg, api, calls, prs, run, remoteFile };
}

describe("gitea_record_change", () => {
  const today = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  })();

  it("opens one PR per thing per day and adds later entries to it", async () => {
    const e = setup({ defaultDocsRepo: "team/ops-notes" });
    const a = await e.run("gitea_record_change", { thing: "web-01", summary: "Installed nginx", why: "serve the site", undo: "apt remove nginx", approvedBy: "the owner in chat" });
    expect(a.details).toMatchObject({ repo: "team/ops-notes", path: "web-01/changelog.md", branch: `bot/changelog/web-01/${today}`, added: false });
    const b = await e.run("gitea_record_change", { thing: "web-01", summary: "Opened port 443", why: "https", undo: "ufw delete allow 443" });
    expect(b.details).toMatchObject({ number: a.details.number, added: true });
    const c = await e.run("gitea_record_change", { thing: "db-01", summary: "Raised max_connections", why: "load", undo: "set it back to 100", details: ["ID: vm-120"] });
    expect(c.details.number).not.toBe(a.details.number);
    expect(e.prs).toHaveLength(2);

    const web = e.remoteFile(`bot/changelog/web-01/${today}`, "web-01/changelog.md");
    expect(web.indexOf("Opened port 443")).toBeLessThan(web.indexOf("Installed nginx"));
    expect(web.indexOf("Installed nginx")).toBeLessThan(web.indexOf("older entry"));
    expect(web).toContain("- **Approved by:** the owner in chat");
    expect(e.prs[0].body).toMatch(/- \d\d:\d\d Installed nginx\n- \d\d:\d\d Opened port 443\n\n---\n/);
    const db = e.remoteFile(`bot/changelog/db-01/${today}`, "db-01/changelog.md");
    expect(db).toMatch(/^# db-01 change log/);
    expect(db).toContain("- ID: vm-120");
  });

  it("starts a new branch when today's PR was already merged", async () => {
    const e = setup({ defaultDocsRepo: "team/ops-notes" });
    await e.run("gitea_record_change", { thing: "web-01", summary: "one", why: "w", undo: "u" });
    e.prs[0].state = "closed";
    const second = await e.run("gitea_record_change", { thing: "web-01", summary: "two", why: "w", undo: "u" });
    expect(second.details.branch).toBe(`bot/changelog/web-01/${today}-2`);
  });

  it("routes by the repo's AGENTS.md, and says so when nothing matches", async () => {
    const md = "## Agent docs\n\n- Purpose: ops\n- Covers: web-*\n- Changelog: hosts/{thing}.md\n";
    const e = setup({}, md);
    const hit = await e.run("gitea_docs_route", { thing: "web-07" });
    expect(hit.details).toMatchObject({ matched: true, repo: "team/ops-notes", path: "hosts/web-07.md", source: "agents.md" });
    const miss = await e.run("gitea_docs_route", { thing: "printer" });
    expect(miss.details.matched).toBe(false);
    expect(miss.content[0].text).toMatch(/Ask the owner/);
    await expect(e.run("gitea_record_change", { thing: "printer", summary: "s", why: "w", undo: "u" })).rejects.toThrow(/Ask the owner which repo/);
    const given = await e.run("gitea_record_change", { thing: "printer", summary: "New toner", why: "empty", undo: "none", repo: "team/ops-notes", path: "devices/{thing}.md" });
    expect(given.details.path).toBe("devices/printer.md");
  });

  it("is refused in automated runs when automation is off", async () => {
    const e = setup({ defaultDocsRepo: "team/ops-notes", automation: "off" });
    const d = await decide("gitea_record_change", { thing: "x" }, e.cfg, e.api, { agentId: "j", trigger: "cron", sessionId: "", sessionKey: "" });
    expect(d.kind).toBe("block");
  });
});

describe("hooks: write-up reminders", () => {
  function load(extra: Record<string, unknown> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook4-"));
    const tokenFile = path.join(dir, "token");
    fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    const config = { baseUrl: "https://git.example.com", owner: "team", tokenFile, sshHost: "git.example.com", authorName: "Bot", authorEmail: "bot@example.com", workdir: path.join(dir, "work"), ...extra };
    const hooks: Record<string, (e: any, c: any) => any> = {};
    const api = {
      pluginConfig: config,
      runtime: { config: { current: () => ({ plugins: { entries: { gitea: { config } } } }) } },
      registerTool: () => {},
      registerCli: () => {},
      on: (name: string, fn: any) => (hooks[name] = fn),
    };
    (entry as any).register(api);
    return hooks;
  }

  it("keeps the rule in every prompt and reminds once about unrecorded changes", async () => {
    const hooks = load({ defaultDocsRepo: "team/ops-notes" });
    const first = await hooks.before_prompt_build({}, { trigger: "user", sessionKey: "k" });
    expect(first.prependContext).toMatch(/one PR per changed thing per day.*team\/ops-notes/s);
    await hooks.after_tool_call({ toolName: "exec", params: { command: "ssh web-01 'sudo systemctl restart nginx'" }, result: { details: { exitCode: 0 } } }, { sessionKey: "k", agentId: "main" });
    await hooks.after_tool_call({ toolName: "exec", params: { command: "ssh web-02 'apt-get install -y x'" }, result: { details: { exitCode: 100 } } }, { sessionKey: "k", agentId: "main" });
    const next = await hooks.before_prompt_build({}, { trigger: "user", sessionKey: "k" });
    expect(next.prependContext).toContain('"thing":"web-01","command":"sudo systemctl restart nginx"');
    expect(next.prependContext).not.toMatch(/web-02/); // failed: not a change
    const again = await hooks.before_prompt_build({}, { trigger: "user", sessionKey: "k" });
    expect(again.prependContext).not.toMatch(/look like they changed/);
  });

  it("forgets a change once it is recorded", async () => {
    const hooks = load();
    await hooks.after_tool_call({ toolName: "exec", params: { command: "ssh web-01 'reboot'" } }, { sessionKey: "k", agentId: "main" });
    await hooks.after_tool_call({ toolName: "gitea_record_change", params: { thing: "web-01" } }, { sessionKey: "k", agentId: "main" });
    const next = await hooks.before_prompt_build({}, { trigger: "user", sessionKey: "k" });
    expect(next.prependContext).not.toMatch(/look like they changed/);
  });

  it("stays quiet when write-ups are off", async () => {
    const hooks = load({ docsOffer: "off", offerPrs: "off" });
    await hooks.after_tool_call({ toolName: "exec", params: { command: "reboot" } }, { sessionKey: "k", agentId: "main" });
    expect(await hooks.before_prompt_build({}, { trigger: "user", sessionKey: "k" })).toBeUndefined();
  });

  it("tells automated runs to record without asking", async () => {
    const hooks = load();
    await hooks.after_tool_call({ toolName: "exec", params: { command: "systemctl restart backup" } }, { sessionKey: "c", agentId: "job", trigger: "cron" });
    const next = await hooks.before_prompt_build({}, { trigger: "cron", sessionKey: "c" });
    expect(next.prependContext).toMatch(/automated run, so don't ask anyone/);
  });
});
