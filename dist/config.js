import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
export const PLUGIN_ID = "gitea";
export const SHELL_GUARD_MODES = ["off", "ask", "block"];
export const OFFER_MODES = ["ask", "off"];
export const AUTOMATION_MODES = ["pr", "off"];
export const DOCS_ORDERS = ["newest-first", "oldest-first"];
export const VERSION_CHECK_MODES = ["warn", "off"];
export const DEFAULT_REMOTE_TEMPLATE = "ssh://{sshUser}@{sshHost}:{sshPort}/{owner}/{repo}.git";
export function expandHome(p) {
    if (!p)
        return p;
    if (p === "~")
        return os.homedir();
    if (p.startsWith("~/"))
        return path.join(os.homedir(), p.slice(2));
    return p;
}
export function defaults() {
    return {
        baseUrl: "",
        owner: "",
        tokenFile: "~/.config/openclaw-gitea/token",
        remoteTemplate: DEFAULT_REMOTE_TEMPLATE,
        sshHost: "",
        sshPort: 22,
        sshUser: "git",
        sshKeyFile: "",
        authorName: "OpenClaw",
        authorEmail: "",
        branchPrefix: "openclaw/",
        workdir: "~/.openclaw/gitea-work",
        repoRules: {},
        shellGuard: "block",
        guardPatterns: [],
        guardExtraHosts: [],
        offerPrs: "ask",
        offerSkipRepos: [],
        automation: "pr",
        dailyCaps: { prs: 5, issues: 10, comments: 30 },
        approvalTimeoutMs: 10 * 60_000,
        copyShared: [],
        copyLimits: { files: 100, fileBytes: 1_000_000, totalBytes: 20_000_000 },
        docsOffer: "ask",
        defaultDocsRepo: "",
        docsRoutes: [],
        docsTrust: [],
        docsPath: "{thing}/changelog.md",
        docsOrder: "newest-first",
        changeSignals: { change: [], look: [] },
        giteaVersionCheck: "warn",
    };
}
function strings(v) {
    return Array.isArray(v) ? v.filter((p) => typeof p === "string" && p.trim() !== "").map((p) => p.trim()) : [];
}
function cap(v, def) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : def;
}
function posInt(v, def) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
}
export class NotConfiguredError extends Error {
    constructor(missing) {
        super(`The Gitea plugin is not set up (missing: ${missing.join(", ")}). ` +
            `Ask the owner to run "openclaw gitea setup" in a terminal on the gateway host.`);
    }
}
/** Merge raw plugin config over defaults and check the required fields. */
export function parseConfig(raw) {
    const d = defaults();
    const r = (raw && typeof raw === "object" ? raw : {});
    const cfg = {
        ...d,
        ...r,
        sshPort: Number(r.sshPort ?? d.sshPort) || 22,
        repoRules: { ...(r.repoRules ?? {}) },
        shellGuard: SHELL_GUARD_MODES.includes(r.shellGuard) ? r.shellGuard : d.shellGuard,
        guardPatterns: strings(r.guardPatterns),
        guardExtraHosts: strings(r.guardExtraHosts).map((h) => h.toLowerCase()),
        offerPrs: OFFER_MODES.includes(r.offerPrs) ? r.offerPrs : d.offerPrs,
        offerSkipRepos: strings(r.offerSkipRepos).map((x) => x.toLowerCase()),
        automation: AUTOMATION_MODES.includes(r.automation) ? r.automation : d.automation,
        dailyCaps: {
            prs: cap(r.dailyCaps?.prs, d.dailyCaps.prs),
            issues: cap(r.dailyCaps?.issues, d.dailyCaps.issues),
            comments: cap(r.dailyCaps?.comments, d.dailyCaps.comments),
        },
        approvalTimeoutMs: Math.min(Math.max(Number(r.approvalTimeoutMs) || d.approvalTimeoutMs, 30_000), 60 * 60_000),
        copyShared: strings(r.copyShared).map((f) => f.trim()).filter(Boolean),
        copyLimits: {
            files: posInt(r.copyLimits?.files, d.copyLimits.files),
            fileBytes: posInt(r.copyLimits?.fileBytes, d.copyLimits.fileBytes),
            totalBytes: posInt(r.copyLimits?.totalBytes, d.copyLimits.totalBytes),
        },
        docsOffer: OFFER_MODES.includes(r.docsOffer) ? r.docsOffer : d.docsOffer,
        defaultDocsRepo: typeof r.defaultDocsRepo === "string" ? r.defaultDocsRepo.trim() : "",
        docsRoutes: (Array.isArray(r.docsRoutes) ? r.docsRoutes : [])
            .filter((x) => !!x && typeof x === "object" && typeof x.repo === "string")
            .map((x) => ({ repo: x.repo.trim(), covers: strings(x.covers), ...(typeof x.path === "string" && x.path.trim() ? { path: x.path.trim() } : {}) })),
        docsTrust: strings(r.docsTrust),
        docsPath: typeof r.docsPath === "string" && r.docsPath.trim() ? r.docsPath.trim() : d.docsPath,
        docsOrder: DOCS_ORDERS.includes(r.docsOrder) ? r.docsOrder : d.docsOrder,
        changeSignals: { change: strings(r.changeSignals?.change), look: strings(r.changeSignals?.look) },
        giteaVersionCheck: VERSION_CHECK_MODES.includes(r.giteaVersionCheck)
            ? r.giteaVersionCheck
            : d.giteaVersionCheck,
    };
    cfg.baseUrl = (cfg.baseUrl || "").replace(/\/+$/, "");
    if (cfg.branchPrefix && !cfg.branchPrefix.endsWith("/"))
        cfg.branchPrefix += "/";
    const missing = [];
    for (const k of ["baseUrl", "owner", "tokenFile", "authorName", "authorEmail"]) {
        if (!cfg[k])
            missing.push(k);
    }
    if (cfg.remoteTemplate.includes("{sshHost}") && !cfg.sshHost)
        missing.push("sshHost");
    if (missing.length)
        throw new NotConfiguredError(missing);
    return cfg;
}
/** Normalize "repo" or "owner/repo" to "owner/repo". */
export function fullName(cfg, repo) {
    const r = (repo || "").trim().replace(/\.git$/, "");
    const full = r.includes("/") ? r : `${cfg.owner}/${r}`;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(full) || full.includes("..")) {
        throw new Error(`"${repo}" is not a repo name. Use "name" or "owner/name", e.g. ${cfg.owner}/notes`);
    }
    return full;
}
export function ruleFor(cfg, full) {
    return cfg.repoRules[full.toLowerCase()] === "direct-push" ? "direct-push" : "pr-only";
}
export function remoteUrl(cfg, full) {
    const [owner, repo] = full.split("/");
    return cfg.remoteTemplate
        .replaceAll("{sshUser}", cfg.sshUser)
        .replaceAll("{sshHost}", cfg.sshHost)
        .replaceAll("{sshPort}", String(cfg.sshPort))
        .replaceAll("{owner}", owner)
        .replaceAll("{repo}", repo);
}
export function checkoutDir(cfg, full) {
    const [owner, repo] = full.split("/");
    return path.join(expandHome(cfg.workdir), owner, repo);
}
/**
 * Read the token at call time. Accepts a bare token file or an env-style file
 * with a GITEA_TOKEN= line. The value is never logged or returned to the model.
 */
export function readToken(cfg) {
    const file = expandHome(cfg.tokenFile);
    let text;
    try {
        text = fs.readFileSync(file, "utf8");
    }
    catch {
        throw new Error(`Can't read the token file (${cfg.tokenFile}). Rerun "openclaw gitea setup".`);
    }
    text = text.replace(/\r/g, "");
    const m = text.match(/^\s*(?:export\s+)?GITEA_TOKEN\s*=\s*["']?([^"'\s]+)["']?\s*$/m);
    const token = m ? m[1] : text.trim().split("\n")[0].trim();
    if (!token || /\s/.test(token)) {
        throw new Error(`The token file (${cfg.tokenFile}) has no usable token. Rerun "openclaw gitea setup".`);
    }
    return token;
}
/** The plugin's own version, from its package.json. */
export function pluginVersion() {
    try {
        let dir = path.dirname(fileURLToPath(import.meta.url));
        for (let i = 0; i < 4; i++) {
            const p = path.join(dir, "package.json");
            if (fs.existsSync(p))
                return JSON.parse(fs.readFileSync(p, "utf8")).version ?? "unknown";
            dir = path.dirname(dir);
        }
    }
    catch {
        /* ignore */
    }
    return "unknown";
}
/** Mode bits of the token file, or null if it can't be read. */
export function tokenFileMode(cfg) {
    try {
        return fs.statSync(expandHome(cfg.tokenFile)).mode & 0o777;
    }
    catch {
        return null;
    }
}
