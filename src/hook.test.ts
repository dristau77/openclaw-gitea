import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import entry from "./index.js";

const realFetch = globalThis.fetch;

/** Swap fetch for one fake during a test; records every call. */
async function withFakeFetch(
  fake: (url: string, init?: any) => Promise<Response>,
  fn: () => Promise<void>,
): Promise<void> {
  const calls: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), method: init?.method ?? "GET" });
    return fake(String(url), init);
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });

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

describe("before_tool_call fails closed when the approval check can't reach Gitea", () => {
  // gitea_update_pr(close) looks the PR up to draw the approval card. If that
  // lookup fails, the hook must block the write instead of letting it through
  // with no approval (audit finding 2: authorization fails open).
  const close = { repo: "notes", number: 7, close: true };

  const scenarios: Array<[string, (url: string) => Promise<Response>]> = [
    ["the PR lookup rejects as a timeout", async () => {
      throw new Error("The operation was aborted due to timeout");
    }],
    ["the PR lookup returns a 500", async () => json({ message: "internal error" }, 500)],
    ["the PR lookup returns non-JSON", async () => new Response("<html>bad gateway</html>", { status: 200 })],
  ];

  for (const [name, fake] of scenarios) {
    it(`blocks a PR close when ${name}`, async () => {
      const hook = load({});
      await withFakeFetch(
        async (url) => {
          if (url.includes("/pulls/7")) return fake(url);
          if (url.includes("/repos/alice/notes")) return json({ full_name: "alice/notes", default_branch: "main", html_url: "u", private: true });
          return json({}, 404);
        },
        async () => {
          const r = await hook("gitea_update_pr", close);
          expect(r.block).toBe(true);
          expect(r.blockReason).toMatch(/Couldn't check whether this needs the owner's approval/);
          expect(r.blockReason).toMatch(/nothing was changed/);
        },
      );
    });
  }

  it("does not block a read tool when the same lookup fails", async () => {
    const hook = load({});
    await withFakeFetch(
      async () => {
        throw new Error("The operation was aborted due to timeout");
      },
      async () => {
        const r = await hook("gitea_view_pr", { repo: "notes", number: 7 });
        expect(r).toBeUndefined();
      },
    );
  });

  it("blocks write tools when the plugin isn't configured (no token file)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-"));
    const hook = load({ tokenFile: path.join(dir, "missing.env"), repoRules: { "alice/notes": "direct-push" } });
    const r = await hook("gitea_push", { repo: "notes" });
    expect(r.block).toBe(true);
    expect(r.blockReason).toMatch(/Couldn't check whether this needs the owner's approval/);
  });

  it("never puts the token in the block reason", async () => {
    const hook = load({});
    await withFakeFetch(
      async () => {
        throw new Error("Request failed with token=***");
      },
      async () => {
        const r = await hook("gitea_update_pr", close);
        expect(r.block).toBe(true);
        expect(r.blockReason).not.toContain("tok_abc123");
        expect(r.blockReason).toMatch(/token=\[redacted\]/);
      },
    );
  });

  it("hides the actual token value when an error quotes it directly", async () => {
    const hook = load({});
    await withFakeFetch(
      async () => {
        throw new Error(`401 from https://g.example/api/v1/repos/alice/notes: Bearer tok_abc123`);
      },
      async () => {
        const r = await hook("gitea_update_pr", close);
        expect(r.block).toBe(true);
        expect(r.blockReason).not.toContain("tok_abc123");
        expect(r.blockReason).toContain("[redacted]");
      },
    );
  });
});
