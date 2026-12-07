import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { approvalRoutes, enabledChannels, findGiteaScripts, scopeFix, toolScopes, workspaceDirs } from "./access.js";
import { parseConfig } from "./config.js";

const NAMES = ["gitea_status", "gitea_push"] as const;

describe("toolScopes", () => {
  it("is quiet when nothing restricts tools", () => {
    expect(toolScopes({}, NAMES, "gitea")).toEqual([]);
    expect(toolScopes({ tools: {} }, NAMES, "gitea").map((s) => s.status)).toEqual(["ok"]);
  });

  it("finds an agent allow-list that hides the tools, and fixes it", () => {
    const full = { agents: { entries: { orch: { tools: { allow: ["read", "exec", "gitea_status"] } } } } };
    const [s] = toolScopes(full, NAMES, "gitea");
    expect(s).toMatchObject({ label: "agent orch", status: "hidden", names: ["gitea_push"] });
    const fix = scopeFix(full, s)!;
    expect(fix.path).toEqual(["agents", "entries", "orch", "tools", "allow"]);
    expect(fix.value).toEqual(["read", "exec", "gitea_status", "gitea_push"]);
  });

  it("accepts wildcards, the plugin id and alsoAllow", () => {
    for (const tools of [{ allow: ["read", "*"] }, { allow: ["read", "group:plugins"] }, { allow: ["read", "gitea"] }, { allow: ["read"], alsoAllow: ["gitea"] }]) {
      expect(toolScopes({ tools }, NAMES, "gitea")[0].status).toBe("ok");
    }
  });

  it("reports deny lists without offering a fix", () => {
    const [s] = toolScopes({ tools: { deny: ["group:plugins"] } }, NAMES, "gitea");
    expect(s).toMatchObject({ label: "all agents", status: "denied", names: ["group:plugins"] });
    expect(scopeFix({}, s)).toBeNull();
  });

  it("flags restricted profiles and fixes them with alsoAllow", () => {
    const full = { tools: { profile: "coding", alsoAllow: ["tts"] } };
    const [s] = toolScopes(full, NAMES, "gitea");
    expect(s.status).toBe("profile");
    expect(scopeFix(full, s)).toMatchObject({ path: ["tools", "alsoAllow"], value: ["tts", "gitea_status", "gitea_push"] });
    expect(toolScopes({ tools: { profile: "full" } }, NAMES, "gitea")[0].status).toBe("ok");
  });

  it("counts an agent once when both forms are present", () => {
    const full = { agents: { entries: { main: { tools: { allow: ["read"] } } }, list: [{ id: "main", tools: { allow: ["read"] } }] } };
    expect(toolScopes(full, NAMES, "gitea").map((s) => s.path.join("."))).toEqual(["agents.entries.main.tools"]);
  });

  it("reads the agents.list form too", () => {
    const s = toolScopes({ agents: { list: [{ id: "main", tools: { allow: ["read"] } }] } }, NAMES, "gitea");
    expect(s[0]).toMatchObject({ path: ["agents", "list", "0", "tools"], label: "agent main", status: "hidden" });
  });
});

describe("approvalRoutes", () => {
  it("is empty when nobody can approve", () => {
    expect(approvalRoutes({ channels: { telegram: { enabled: true } } })).toEqual([]);
    expect(approvalRoutes({ channels: { telegram: { execApprovals: { enabled: false, approvers: ["1"] } } } })).toEqual([]);
    expect(approvalRoutes({ approvals: { plugin: { enabled: true, targets: [] } } })).toEqual([]);
  });
  it("finds channel approvers, plugin forwarding and owners", () => {
    expect(approvalRoutes({ channels: { telegram: { execApprovals: { approvers: ["123"] } } } })).toEqual(["telegram approvers"]);
    expect(approvalRoutes({ approvals: { plugin: { enabled: true, targets: [{ channel: "slack", to: "U1" }] } } })).toEqual(["approvals.plugin"]);
    expect(approvalRoutes({ commands: { ownerAllowFrom: ["discord:1"] } })).toEqual(["owner list (commands.ownerAllowFrom)"]);
  });
  it("skips disabled channels", () => {
    expect(approvalRoutes({ channels: { telegram: { enabled: false, execApprovals: { approvers: ["1"] } } } })).toEqual([]);
    expect(enabledChannels({ channels: { telegram: { enabled: true }, slack: { enabled: false } } })).toEqual(["telegram"]);
  });
});

describe("findGiteaScripts", () => {
  const cfg = parseConfig({
    baseUrl: "https://git.example.com",
    owner: "alice",
    tokenFile: "/opt/secrets/gitea.env",
    sshHost: "10.0.0.5",
    authorName: "Bot",
    authorEmail: "bot@example.com",
  });
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
  const put = (rel: string, text: string, mode = 0o644) => {
    const p = path.join(ws, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, { mode });
    return p;
  };
  const wrapper = put("skills/infra/scripts/gitea.sh", "curl https://git.example.com/api/v1/$1\n", 0o755);
  const tokenUser = put("bin/pr.py", "open('/opt/secrets/gitea.env')\n");
  put("skills/infra/SKILL.md", "The server is git.example.com\n"); // docs, not a script
  put("scripts/other.sh", "echo hello\n", 0o755);
  put("skills/x/node_modules/y/z.js", "git.example.com\n");
  put("notes/run.sh", "git.example.com\n", 0o755); // outside the scanned folders

  it("finds scripts that name the server or the token file", () => {
    const hits = findGiteaScripts([ws], cfg);
    expect(hits.map((h) => h.file).sort()).toEqual([tokenUser, wrapper].sort());
    expect(hits.map((h) => h.pattern).sort()).toEqual(["gitea.sh", "pr.py"]);
  });

  it("collects workspace folders from the config", () => {
    const full = { agents: { defaults: { workspace: "/w/main" }, entries: { a: { workspace: "/w/a" }, b: {} }, list: [{ workspace: "/w/main" }] } };
    expect(workspaceDirs(full).sort()).toEqual(["/w/a", "/w/main"]);
  });
});
