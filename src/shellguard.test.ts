import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";
import { approvalText, inspectCall, inspectText, secretMarkers } from "./shellguard.js";

const cfg = parseConfig({
  baseUrl: "https://git.example.com",
  owner: "alice",
  tokenFile: "/opt/secrets/gitea.env",
  sshHost: "10.0.0.5",
  sshKeyFile: "~/.ssh/id_ed25519_gitea",
  authorName: "Bot",
  authorEmail: "bot@example.com",
  guardPatterns: ["gitea.sh"],
});
const exec = (command: string, extra: Record<string, unknown> = {}) => inspectCall("exec", { command, ...extra }, cfg);

describe("parseConfig guard settings", () => {
  it("defaults to block with no patterns", () => {
    const c = parseConfig({ ...cfg, shellGuard: undefined, guardPatterns: undefined });
    expect(c.shellGuard).toBe("block");
    expect(c.guardPatterns).toEqual([]);
  });
  it("rejects unknown modes and junk patterns", () => {
    const c = parseConfig({ ...cfg, shellGuard: "maybe", guardPatterns: ["  x.sh ", "", 3] });
    expect(c.shellGuard).toBe("block");
    expect(c.guardPatterns).toEqual(["x.sh"]);
  });
});

describe("inspectText", () => {
  it.each([
    ["cat /opt/secrets/gitea.env", "secret"],
    ["source secrets/gitea.env && echo ok", "secret"],
    ["sed 's/=.*//' gitea.env", "secret"],
    ["ssh -i ~/.ssh/id_ed25519_gitea git@x", "secret"],
    ['curl -H "Authorization: token $GITEA_TOKEN" https://x', "secret"],
    ["cat ~/.config/tea/config.yml", "secret"],
    ["curl -X POST https://git.example.com/api/v1/repos/alice/x/contents/a.md", "host"],
    ["git clone https://git.example.com/alice/x.git /tmp/x", "host"],
    ["ssh -p 22 gitea@10.0.0.5", "host"],
    ["tea pulls --repo alice/x", "tea"],
    ["cd /tmp && tea login add --url x", "tea"],
    ["./skills/infra/scripts/gitea.sh repos", "pattern"],
  ])("flags %j as %s", (cmd, rule) => {
    expect(inspectText(cmd, cfg)?.rule).toBe(rule);
  });

  it.each([
    "ls -la /opt/secrets/",
    "git status && git log --oneline -3",
    "curl https://example.com/api",
    "ping 10.0.0.50",
    "echo git.example.community",
    "python3 steady.py",
    "cat notes/teapot.md",
  ])("leaves %j alone", (cmd) => {
    expect(inspectText(cmd, cfg)).toBeNull();
  });

  it("covers the default token file without matching any file called token", () => {
    const c = parseConfig({ ...cfg, tokenFile: "~/.config/openclaw-gitea/token" });
    expect(secretMarkers(c)).toContain("openclaw-gitea/token");
    expect(secretMarkers(c)).not.toContain("token");
    expect(inspectText("cat ~/.config/openclaw-gitea/token", c)?.rule).toBe("secret");
    expect(inspectText("cat ./token", c)).toBeNull();
  });
});

describe("inspectCall", () => {
  it("does nothing when the guard is off", async () => {
    const off = parseConfig({ ...cfg, shellGuard: "off" });
    expect(await inspectCall("exec", { command: "cat /opt/secrets/gitea.env" }, off)).toBeNull();
  });

  it("ignores the plugin's own and unrelated tools", async () => {
    expect(await inspectCall("web_fetch", { url: "https://git.example.com" }, cfg)).toBeNull();
    expect(await inspectCall("memory_store", { text: "git push" }, cfg)).toBeNull();
  });

  it("checks only paths for file tools", async () => {
    expect((await inspectCall("read", { path: "/opt/secrets/gitea.env" }, cfg))?.rule).toBe("secret");
    expect((await inspectCall("read", { path: "/home/x/.ssh/id_ed25519_gitea" }, cfg))?.rule).toBe("secret");
    // writing docs that mention the server is fine
    expect(await inspectCall("write", { path: "/tmp/notes.md", content: "server: git.example.com, token in gitea.env" }, cfg)).toBeNull();
    expect((await inspectCall("apply_patch", { input: "x" }, cfg, ["/opt/secrets/gitea.env"]))?.rule).toBe("secret");
  });

  it("checks input sent to a running process", async () => {
    expect((await inspectCall("process", { action: "write", sessionId: "s1", data: "git push origin main\n" }, cfg))?.rule).toBe("push");
  });

  describe("git push", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "guard-"));
    const mk = (name: string, remote: string) => {
      const d = path.join(tmp, name);
      fs.mkdirSync(d);
      execFileSync("git", ["init", "-q", d]);
      execFileSync("git", ["-C", d, "remote", "add", "origin", remote]);
      return d;
    };
    const giteaRepo = mk("gitea-repo", "ssh://gitea@10.0.0.5:22/alice/x.git");
    const githubRepo = mk("github-repo", "git@github.com:alice/x.git");

    it("is guarded when it can't tell where it goes", async () => {
      expect((await exec("git push"))?.rule).toBe("push");
      expect((await exec("git push --force origin main"))?.rule).toBe("push");
    });
    it("is guarded in a repo whose remote is the Gitea server", async () => {
      expect((await exec(`cd ${giteaRepo} && git push origin HEAD`))?.rule).toBe("push");
      expect((await exec(`git -C ${giteaRepo} push`))?.rule).toBe("push");
      expect((await exec("git push", { workdir: giteaRepo }))?.rule).toBe("push");
    });
    it("is allowed in a repo whose remotes are elsewhere", async () => {
      expect(await exec(`cd ${githubRepo} && git push origin HEAD`)).toBeNull();
      expect(await exec("git push", { workdir: githubRepo })).toBeNull();
    });
    it("is allowed when it names only another host", async () => {
      expect(await exec("git push https://github.com/alice/x.git HEAD:main")).toBeNull();
      expect(await exec("git push git@github.com:alice/x.git main")).toBeNull();
    });
    it("is guarded when any repo in the command points at Gitea", async () => {
      expect((await exec(`cd ${githubRepo} && git push && cd ${giteaRepo} && git push`))?.rule).toBe("push");
    });
    it("leaves other git commands alone", async () => {
      expect(await exec("git log --grep=fix -3")).toBeNull();
      expect(await exec("git commit -m 'push notes'")).toBeNull();
    });
  });
});

describe("approvalText", () => {
  it("shows the command without the token", () => {
    const t = approvalText({ rule: "host", detail: "talks to the Gitea server" }, "exec", { command: "curl -H 'token abc123secret' x" }, "abc123secret");
    expect(t).toContain("<token>");
    expect(t).not.toContain("abc123secret");
  });
});
