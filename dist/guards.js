import * as path from "node:path";
/** File names that should never be committed. */
const SECRET_NAME_PATTERNS = [
    /(^|\/)\.env(\..*)?$/i,
    /\.env$/i,
    /\.(key|pem|p12|pfx|keystore|jks)$/i,
    /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
    /(^|\/)\.netrc$/i,
    /(^|\/)\.git-credentials$/i,
    /(^|\/)credentials(\.json)?$/i,
];
/** Content that looks like a credential. Applied to added lines of the staged diff. */
const SECRET_CONTENT_PATTERNS = [
    ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}\b/],
    ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}\b/],
    ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
    ["Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
    ["OpenAI/Anthropic-style key", /\bsk-(ant-)?[A-Za-z0-9_-]{20,}\b/],
    [
        "assigned secret",
        /\b(token|secret|passwd|password|api[_-]?key|access[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?[A-Za-z0-9_\-+/=]{16,}/i,
    ],
];
export function secretFileName(file) {
    const f = file.replace(/\\/g, "/");
    if (/\.(example|sample|template)$/i.test(f))
        return null;
    return SECRET_NAME_PATTERNS.some((re) => re.test(f)) ? "file name looks like a secrets file" : null;
}
/**
 * Scan a unified diff (git diff --cached) for credentials.
 * `knownSecrets` are exact values (e.g. the plugin's own token) that must never appear.
 */
export function scanDiff(diff, knownSecrets = []) {
    const findings = [];
    let file = "";
    for (const line of diff.split("\n")) {
        if (line.startsWith("+++ ")) {
            file = line.slice(4).replace(/^b\//, "");
            continue;
        }
        if (!line.startsWith("+") || line.startsWith("+++"))
            continue;
        const added = line.slice(1);
        for (const s of knownSecrets) {
            if (s && s.length >= 8 && added.includes(s))
                findings.push({ file, reason: "contains the Gitea token" });
        }
        for (const [name, re] of SECRET_CONTENT_PATTERNS) {
            if (re.test(added))
                findings.push({ file, reason: `looks like a ${name}` });
        }
    }
    // one finding per file+reason
    const seen = new Set();
    return findings.filter((f) => {
        const k = `${f.file}\0${f.reason}`;
        if (seen.has(k))
            return false;
        seen.add(k);
        return true;
    });
}
/** Resolve a repo-relative path inside a checkout, refusing escapes and the .git folder. */
export function safeJoin(root, rel) {
    const cleaned = (rel || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleaned)
        throw new Error("Give a file path inside the repo, e.g. notes/todo.md");
    const abs = path.resolve(root, cleaned);
    const relBack = path.relative(root, abs);
    if (relBack.startsWith("..") || path.isAbsolute(relBack)) {
        throw new Error(`Refused: "${rel}" points outside the repo.`);
    }
    if (relBack.split(path.sep)[0] === ".git")
        throw new Error("Refused: files under .git can't be written.");
    return abs;
}
/** Branch names the agent may create: prefixed, no odd characters. */
export function agentBranch(prefix, branch) {
    const b = (branch || "").trim();
    if (!b)
        throw new Error("Give a branch name, e.g. add-checklist");
    if (!/^[A-Za-z0-9._\/-]+$/.test(b) || b.includes("..") || b.endsWith("/") || b.endsWith(".lock")) {
        throw new Error(`"${branch}" isn't a valid branch name. Use letters, numbers, - _ . /`);
    }
    return b.startsWith(prefix) ? b : `${prefix}${b}`;
}
