import { describe, expect, it } from "vitest";
import { agentBranch, safeJoin, scanDiff, secretFileName } from "./guards.js";

describe("secretFileName", () => {
  it.each([".env", "config/.env.local", "prod.env", "id_ed25519", "keys/server.pem", "app.key", ".git-credentials"])(
    "flags %s",
    (f) => expect(secretFileName(f)).not.toBeNull(),
  );
  it.each(["README.md", "env.md", ".env.example", "notes/keys.md", "src/token.ts"])("allows %s", (f) =>
    expect(secretFileName(f)).toBeNull(),
  );
});

describe("scanDiff", () => {
  const diff = (line: string) => `diff --git a/x b/x\n+++ b/notes/x.md\n@@ -0,0 +1 @@\n+${line}\n`;
  it("finds a private key header", () => {
    expect(scanDiff(diff("-----BEGIN OPENSSH PRIVATE KEY-----"))[0].reason).toMatch(/private key/);
  });
  it("finds an assigned secret", () => {
    expect(scanDiff(diff("API_KEY=abcdefghijklmnop1234"))).toHaveLength(1);
  });
  it("finds the known token anywhere in an added line", () => {
    const f = scanDiff(diff("the value is 0123456789abcdef0123 ok"), ["0123456789abcdef0123"]);
    expect(f.some((x) => x.reason.includes("Gitea token"))).toBe(true);
  });
  it("ignores removed lines and plain prose", () => {
    expect(scanDiff("+++ b/a.md\n-token=abcdefghijklmnop1234\n+The token lives in a file.\n")).toEqual([]);
  });
});

describe("safeJoin", () => {
  it("keeps paths inside the checkout", () => {
    expect(safeJoin("/w/r", "notes/a.md")).toBe("/w/r/notes/a.md");
  });
  it.each(["../x", "notes/../../x", ".git/config"])("refuses %s", (p) => {
    expect(() => safeJoin("/w/r", p)).toThrow(/Refused/);
  });
});

describe("agentBranch", () => {
  it("adds the prefix once", () => {
    expect(agentBranch("openclaw/", "fix-x")).toBe("openclaw/fix-x");
    expect(agentBranch("openclaw/", "openclaw/fix-x")).toBe("openclaw/fix-x");
  });
  it.each(["", "a b", "x..y", "x/", "x.lock", "~x"])("rejects %j", (b) => {
    expect(() => agentBranch("openclaw/", b)).toThrow();
  });
});
