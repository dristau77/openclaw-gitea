import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { GiteaApi } from "./api.js";
import { NotConfiguredError, fullName, parseConfig, readToken, remoteUrl, ruleFor } from "./config.js";
import { triggerWords } from "./runctx.js";

const base = {
  baseUrl: "https://git.example.com/",
  owner: "alice",
  tokenFile: "/tmp/none",
  sshHost: "git.example.com",
  authorName: "Bot",
  authorEmail: "bot@example.com",
};

describe("parseConfig", () => {
  it("reports what is missing", () => {
    expect(() => parseConfig({})).toThrow(NotConfiguredError);
    expect(() => parseConfig({ ...base, owner: "" })).toThrow(/owner/);
  });
  it("normalizes url and prefix", () => {
    const c = parseConfig({ ...base, branchPrefix: "bot" });
    expect(c.baseUrl).toBe("https://git.example.com");
    expect(c.branchPrefix).toBe("bot/");
  });
});

describe("names and rules", () => {
  const c = parseConfig({ ...base, repoRules: { "alice/notes": "direct-push" } });
  it("fills in the owner", () => expect(fullName(c, "notes")).toBe("alice/notes"));
  it.each(["", "a/b/c", "../x", "a b", "x/..y"])("rejects %j", (r) => expect(() => fullName(c, r)).toThrow());
  it("defaults to pr-only", () => {
    expect(ruleFor(c, "alice/notes")).toBe("direct-push");
    expect(ruleFor(c, "Alice/Notes")).toBe("direct-push");
    expect(ruleFor(c, "alice/other")).toBe("pr-only");
  });
  it("builds the ssh remote", () => {
    expect(remoteUrl(c, "alice/notes")).toBe("ssh://git@git.example.com:22/alice/notes.git");
  });
});

describe("readToken", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gt-"));
  it("reads a bare token", () => {
    const f = path.join(dir, "t1");
    fs.writeFileSync(f, "abc123def456\n");
    expect(readToken(parseConfig({ ...base, tokenFile: f }))).toBe("abc123def456");
  });
  it("reads GITEA_TOKEN from an env file with CRLF", () => {
    const f = path.join(dir, "t2");
    fs.writeFileSync(f, "GITEA_URL=https://x\r\nGITEA_TOKEN=tok987654321\r\n");
    expect(readToken(parseConfig({ ...base, tokenFile: f }))).toBe("tok987654321");
  });
  it("explains a missing file without leaking anything", () => {
    expect(() => readToken(parseConfig({ ...base, tokenFile: path.join(dir, "nope") }))).toThrow(/setup/);
  });
});

describe("triggerWords", () => {
  it("uses 'an' before vowels, so the footer reads 'an event run', not 'a event run'", () => {
    expect(triggerWords("event")).toBe("an event run");
    expect(triggerWords("cron")).toBe("a scheduled run");
    expect(triggerWords("")).toBe("a chat with its owner");
    expect(triggerWords("weird")).toBe("a weird run");
  });
});

describe("GiteaApi", () => {
  it("never sends DELETE or PUT, and never calls merge", async () => {
    const calls: string[] = [];
    const fake: typeof fetch = (async (url: any) => {
      calls.push(String(url));
      return new Response("{}", { status: 200 });
    }) as any;
    const api: any = new GiteaApi({ baseUrl: "https://g" }, "T", fake);
    await expect(api.send("DELETE", "/repos/a/b")).rejects.toThrow(/Refused/);
    await expect(api.send("PUT", "/repos/a/b")).rejects.toThrow(/Refused/);
    await expect(api.post("/repos/a/b/pulls/1/merge", {})).rejects.toThrow(/never merges/);
    expect(calls).toEqual([]);
  });
  it("sends the token only in the header", async () => {
    let seen: { url: string; auth: string } = { url: "", auth: "" };
    const fake: typeof fetch = (async (url: any, init: any) => {
      seen = { url: String(url), auth: init.headers.Authorization };
      return new Response('{"version":"1.21.11"}', { status: 200 });
    }) as any;
    await new GiteaApi({ baseUrl: "https://g" }, "SECRET123", fake).version();
    expect(seen.url).toBe("https://g/api/v1/version");
    expect(seen.url).not.toContain("SECRET123");
    expect(seen.auth).toBe("token SECRET123");
  });
  it("adds a hint to errors", async () => {
    const fake: typeof fetch = (async () => new Response("not found", { status: 404 })) as any;
    await expect(new GiteaApi({ baseUrl: "https://g" }, "T", fake).get("/repos/a/b")).rejects.toThrow(/404.*Hint/);
  });
});
