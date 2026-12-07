import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import entry from "./index.js";

function load(extra: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-"));
  const tokenFile = path.join(dir, "gitea.env");
  fs.writeFileSync(tokenFile, "GITEA_TOKEN=tok_abc123\n", { mode: 0o600 });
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
  const hooks: Array<(e: any) => any> = [];
  const api = {
    pluginConfig: config,
    runtime: { config: { current: () => ({ plugins: { entries: { gitea: { config } } } }) } },
    registerTool: () => {},
    registerCli: () => {},
    on: (name: string, fn: any) => name === "before_tool_call" && hooks.push(fn),
  };
  (entry as any).register(api);
  return (toolName: string, params: Record<string, unknown>) => hooks[0]({ toolName, params });
}

describe("before_tool_call hook", () => {
  it("blocks a shell bypass in block mode", async () => {
    const hook = load({ shellGuard: "block" });
    const r = await hook("exec", { command: "curl -X POST https://git.example.com/api/v1/repos/alice/x/pulls" });
    expect(r.block).toBe(true);
    expect(r.blockReason).toMatch(/shell guard.*gitea_\* tools/s);
  });

  it("asks in ask mode, without showing the token", async () => {
    const hook = load({ shellGuard: "ask" });
    const r = await hook("exec", { command: "curl -H 'token tok_abc123' https://git.example.com/api/v1/user" });
    expect(r.block).toBeUndefined();
    expect(r.requireApproval).toMatchObject({ pluginId: "gitea", allowedDecisions: ["allow-once", "deny"] });
    expect(r.requireApproval.description).toContain("<token>");
    expect(r.requireApproval.description).not.toContain("tok_abc123");
  });

  it("lets ordinary commands and everything in off mode through", async () => {
    expect(await load({})("exec", { command: "ls -la && git status" })).toBeUndefined();
    expect(await load({ shellGuard: "off" })("exec", { command: "git push" })).toBeUndefined();
  });

  it("still applies the gitea tool rules", async () => {
    const r = await load({})("gitea_create_repo", { name: "x" });
    expect(r.requireApproval.title).toMatch(/Create Gitea repo alice\/x/);
  });
});
