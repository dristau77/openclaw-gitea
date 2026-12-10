import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { approvalRoutes, enabledChannels, findGiteaScripts, readConfigFile, scopeFix, teaHasLogin, toolScopes, workspaceDirs, } from "./access.js";
import { logPath, todaysActions } from "./actionlog.js";
import { GiteaApi, GiteaHttpError } from "./api.js";
import { scopeReport, versionLine } from "./compat.js";
import { AUTOMATION_MODES, OFFER_MODES, PLUGIN_ID, SHELL_GUARD_MODES, defaults, expandHome, parseConfig, pluginVersion, readToken, remoteUrl, tokenFileMode, } from "./config.js";
import { checkout, checkoutStates, commit, git, push } from "./git.js";
import { RouteBook, parseAgentDocs } from "./docs.js";
import { DOCS_ORDERS } from "./config.js";
import { giteaRepoOfDir } from "./offers.js";
import { readInside, writeInside } from "./guards.js";
import { guardHosts } from "./shellguard.js";
import { TOOL_NAMES } from "./tools.js";
// ---------------------------------------------------------------- helpers
function currentRaw(api) {
    try {
        const c = api.runtime?.config?.current?.()?.plugins?.entries?.[PLUGIN_ID]?.config;
        if (c)
            return c;
    }
    catch {
        /* ignore */
    }
    return (api.pluginConfig ?? {});
}
/**
 * The whole OpenClaw config, or null. The config file comes first: its paths are the
 * ones setup writes back. The runtime view is the fallback; it may be normalized.
 */
function fullConfig(api) {
    const file = readConfigFile();
    if (file && typeof file === "object")
        return file;
    try {
        const c = api.runtime?.config?.current?.();
        if (c && typeof c === "object")
            return c;
    }
    catch {
        /* nothing else to try */
    }
    return null;
}
function setAt(obj, p, value) {
    let o = obj;
    for (const k of p.slice(0, -1)) {
        o[k] ??= {};
        o = o[k];
    }
    o[p[p.length - 1]] = value;
}
/** Save the plugin settings plus any other config changes the owner agreed to, in one write. */
async function saveConfig(api, cfg, changes = []) {
    const all = [
        { path: ["plugins", "entries", PLUGIN_ID, "config"], value: JSON.parse(JSON.stringify(cfg)) },
        ...changes.map((c) => ({ path: c.path, value: JSON.parse(JSON.stringify(c.value)) })),
    ];
    if (api.runtime?.config?.mutateConfigFile) {
        await api.runtime.config.mutateConfigFile({
            afterWrite: { mode: "auto" },
            mutate(draft) {
                for (const c of all)
                    setAt(draft, c.path, c.value);
            },
        });
        return;
    }
    // Fallback: the CLI's own config writer, one path at a time.
    for (const c of all) {
        await new Promise((resolve, reject) => {
            execFile(process.execPath, [process.argv[1], "config", "set", c.path.join("."), JSON.stringify(c.value), "--strict-json"], (err, _out, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve()));
        });
    }
}
/** Read a line without echoing it (for the token). */
function askHidden(prompt) {
    return new Promise((resolve, reject) => {
        const stdin = process.stdin;
        if (!stdin.isTTY) {
            reject(new Error("Setup needs an interactive terminal to read the token."));
            return;
        }
        process.stdout.write(prompt);
        let value = "";
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding("utf8");
        const onData = (chunk) => {
            for (const ch of chunk) {
                if (ch === "\r" || ch === "\n") {
                    stdin.setRawMode(false);
                    stdin.pause();
                    stdin.off("data", onData);
                    process.stdout.write("\n");
                    resolve(value);
                    return;
                }
                if (ch === "\u0003") {
                    stdin.setRawMode(false);
                    process.stdout.write("\n");
                    reject(new Error("Cancelled."));
                    return;
                }
                if (ch === "\u007f" || ch === "\b")
                    value = value.slice(0, -1);
                else
                    value += ch;
            }
        };
        stdin.on("data", onData);
    });
}
function writeTokenFile(file, token) {
    const abs = expandHome(file);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    fs.writeFileSync(abs, token + "\n", { mode: 0o600 });
    fs.chmodSync(abs, 0o600);
}
function getProfile(full, p) {
    const t = p.reduce((o, k) => (o == null ? undefined : o[k]), full);
    return typeof t?.profile === "string" ? t.profile : "";
}
// ---------------------------------------------------------------- setup
export async function runSetup(api) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = async (q, def = "") => {
        const a = (await rl.question(def ? `${q} [${def}]: ` : `${q}: `)).trim();
        return a || def;
    };
    const yes = async (q, def) => {
        const a = (await ask(`${q} (${def ? "Y/n" : "y/N"})`)).toLowerCase();
        return a ? a.startsWith("y") : def;
    };
    const prev = { ...defaults(), ...currentRaw(api) };
    const cfg = { ...prev, repoRules: { ...(prev.repoRules ?? {}) }, dailyCaps: { ...defaults().dailyCaps, ...(prev.dailyCaps ?? {}) } };
    console.log("Gitea plugin setup. Press Enter to keep the value in [brackets].\n");
    try {
        // 1. Server
        for (;;) {
            cfg.baseUrl = (await ask("Gitea URL (e.g. https://git.example.com)", prev.baseUrl)).replace(/\/+$/, "");
            try {
                const v = await new GiteaApi(cfg, "").version();
                const vl = versionLine(v);
                console.log(`  ${vl.level === "OK" ? "OK" : "Note"}: ${vl.text}`);
                break;
            }
            catch (e) {
                console.log(`  Can't reach it: ${e.message}`);
                if (!(await yes("Try another URL?", true)))
                    break;
            }
        }
        // 2. Token
        console.log("\nAPI token. Press Enter to keep the current one, type the path of a file that holds it\n" +
            "(the bare token, or an env file with GITEA_TOKEN=...), or type 'new' to paste a new token.");
        let token = "";
        for (;;) {
            const a = await ask("Token", prev.tokenFile ? "keep" : "new");
            if (a === "new") {
                const t = (await askHidden("Paste the token (hidden): ")).trim();
                const file = defaults().tokenFile;
                writeTokenFile(file, t);
                cfg.tokenFile = file;
                console.log(`  Saved to ${file} (mode 600).`);
            }
            else if (a !== "keep") {
                cfg.tokenFile = a;
            }
            try {
                token = readToken(cfg);
                const repos = await new GiteaApi(cfg, token).allRepos();
                console.log(`  OK: the token can see ${repos.length} repo(s).`);
                const mode = tokenFileMode(cfg);
                if (mode !== null && (mode & 0o077) !== 0) {
                    console.log(`  Warning: ${cfg.tokenFile} is readable by other users (mode ${mode.toString(8)}). Run: chmod 600 ${cfg.tokenFile}`);
                }
                break;
            }
            catch (e) {
                console.log(`  ${e.message}`);
                if (!(await yes("Try again?", true)))
                    throw new Error("Setup stopped: no working token.");
            }
        }
        const gapi = new GiteaApi(cfg, token);
        for (const l of await tokenScopeLines(gapi))
            console.log(`  ${l.level === "OK" ? "OK" : "Note"}: ${l.text}`);
        // 3. Account
        let login = "";
        try {
            const me = await gapi.get("/user");
            login = me.login ?? "";
            // Gitea 28 has bot accounts: say so, since commits and PRs then show as the bot.
            if (me.type === "Bot")
                console.log(`  The token belongs to the bot account ${login}; PRs and comments will show as it.`);
        }
        catch {
            /* tokens limited to repo scope can't read /user */
        }
        cfg.owner = await ask("Account (user or organization that owns the repos)", prev.owner || login);
        // 4. Repo rules
        const all = await gapi.allRepos();
        const mine = all.filter((r) => String(r.owner?.login ?? "").toLowerCase() === cfg.owner.toLowerCase());
        console.log(`\n${cfg.owner} has ${mine.length} repo(s). Every repo is pr-only unless you list it here:`);
        for (const r of mine)
            console.log(`  ${r.name.padEnd(28)} ${cfg.repoRules[r.full_name.toLowerCase()] ?? "pr-only"}`);
        const curDirect = mine.filter((r) => cfg.repoRules[r.full_name.toLowerCase()] === "direct-push").map((r) => r.name);
        for (;;) {
            const a = await ask("Repos that may take direct pushes to their default branch (comma-separated, '-' for none)", curDirect.join(",") || "-");
            const names = a === "-" ? [] : a.split(",").map((s) => s.trim()).filter(Boolean);
            const unknown = names.filter((n) => !mine.some((r) => r.name.toLowerCase() === n.toLowerCase()));
            if (unknown.length) {
                console.log(`  Not found: ${unknown.join(", ")}`);
                continue;
            }
            const rules = {};
            for (const r of mine) {
                rules[r.full_name.toLowerCase()] = names.some((n) => n.toLowerCase() === r.name.toLowerCase()) ? "direct-push" : "pr-only";
            }
            // keep rules for repos of other owners that were set before
            for (const [k, v] of Object.entries(cfg.repoRules))
                if (!(k in rules))
                    rules[k] = v;
            cfg.repoRules = rules;
            break;
        }
        // 5. Git over SSH
        console.log("\nGit over SSH (used to clone and push).");
        const urlHost = (() => {
            try {
                return new URL(cfg.baseUrl).hostname;
            }
            catch {
                return "";
            }
        })();
        cfg.sshHost = await ask("SSH host", prev.sshHost || urlHost);
        cfg.sshPort = Number(await ask("SSH port", String(prev.sshPort || 22))) || 22;
        cfg.sshUser = await ask("SSH user", prev.sshUser || "git");
        const guessKey = ["~/.ssh/id_ed25519", "~/.ssh/id_rsa"].find((k) => fs.existsSync(expandHome(k))) ?? "";
        cfg.sshKeyFile = await ask("SSH private key file ('-' for ssh defaults)", prev.sshKeyFile || guessKey || "-");
        if (cfg.sshKeyFile === "-")
            cfg.sshKeyFile = "";
        if (mine.length) {
            try {
                await git(cfg, ["ls-remote", "--heads", remoteUrl(cfg, mine[0].full_name)], undefined, 30_000);
                console.log(`  OK: SSH access to ${mine[0].full_name} works.`);
            }
            catch (e) {
                console.log(`  SSH test failed: ${e.message}`);
                if (!(await yes("Save these SSH settings anyway?", false)))
                    throw new Error("Setup stopped at the SSH step.");
            }
        }
        // 6. Identity and workspace
        console.log("\nCommits made by the agent use this name and email (the email needn't be a real mailbox).");
        cfg.authorName = await ask("Commit author name", prev.authorName || "OpenClaw");
        for (;;) {
            cfg.authorEmail = await ask("Commit author email", prev.authorEmail || (urlHost ? `openclaw@${urlHost}` : ""));
            if (/^[^\s@]+@[^\s@]+$/.test(cfg.authorEmail))
                break;
            console.log("  That doesn't look like an email address.");
        }
        cfg.branchPrefix = await ask("Prefix for branches the agent creates", prev.branchPrefix || "openclaw/");
        cfg.workdir = await ask("Folder for clones", prev.workdir || defaults().workdir);
        // 6b. Shared hand-off folder for gitea_copy_in (optional).
        console.log("\ngitea_copy_in copies files from the calling agent's own workspace and local clones of this server's repos.");
        console.log("A shared hand-off folder lets any agent copy from it, for deliberate agent-to-agent hand-offs.");
        // Rerunning setup must not silently wipe folders the owner set up: show
        // the current list and default to keeping it; "-" clears it.
        const prevShared = (prev.copyShared ?? []).filter(Boolean);
        const sharedAnswer = await ask(`Shared hand-off folders (comma-separated, '-' for none)${prevShared.length ? ` [${prevShared.join(", ")}]` : ""}`, prevShared.length ? prevShared.join(", ") : "");
        if (sharedAnswer.trim() === "-") {
            cfg.copyShared = [];
        }
        else {
            cfg.copyShared = sharedAnswer.split(",").map((s) => s.trim()).filter(Boolean);
        }
        const lim = cfg.copyLimits;
        const mb = (n) => (n >= 1_000_000 ? `${n / 1_000_000} MB` : `${Math.round(n / 1000)} KB`);
        console.log(`  Copy limits per call: ${lim.files} files, ${mb(lim.fileBytes)} per file, ${mb(lim.totalBytes)} total (copyLimits in config).`);
        // 7. Agent access
        const changes = [];
        const full = fullConfig(api);
        console.log("\nAgent access.");
        if (!full) {
            console.log("  Can't read the OpenClaw config, so tool lists and approvals aren't checked. Run \"openclaw gitea doctor\" later.");
        }
        else {
            // 7a. Tool allow-lists that hide the gitea_* tools
            const scopes = toolScopes(full, TOOL_NAMES, PLUGIN_ID);
            const problems = scopes.filter((s) => s.status !== "ok");
            if (!problems.length) {
                console.log(`  OK: no tool allow-list hides the gitea tools (${scopes.length} tool polic${scopes.length === 1 ? "y" : "ies"} checked).`);
            }
            for (const s of problems) {
                if (s.status === "denied") {
                    console.log(`  ${s.label}: its deny list (${s.path.join(".")}.deny) removes the gitea tools: ${s.names.join(", ")}. Change that by hand if the agent should use them.`);
                    continue;
                }
                const why = s.status === "hidden" ? "only allows listed tools, and the gitea tools aren't listed" : `uses the "${getProfile(full, s.path)}" tool profile, which may leave plugin tools out`;
                console.log(`  ${s.label} ${why}. Without them it can't use this plugin and falls back to plain git or curl.`);
                const fix = scopeFix(full, s);
                if (fix && (await yes(`  Let ${s.label} use the gitea tools?`, true)))
                    changes.push(fix);
            }
            // 7b. Somewhere to answer approval requests
            const routes = approvalRoutes(full);
            if (routes.length) {
                console.log(`  OK: approval requests can be answered via ${routes.join(", ")}.`);
            }
            else {
                console.log("  No chat approver is set, so actions that need your approval (pushing to a direct-push repo's default\n" +
                    "  branch, creating a repo, closing a PR) are refused when asked from a chat.");
                if (enabledChannels(full).includes("telegram")) {
                    for (;;) {
                        const id = await ask("  Your numeric Telegram user ID, to get approve/deny buttons in Telegram ('-' to skip)", "-");
                        if (id === "-")
                            break;
                        if (/^\d{3,20}$/.test(id)) {
                            changes.push({
                                path: ["channels", "telegram", "execApprovals", "approvers"],
                                value: [id],
                                note: `Telegram approver ${id} (channels.telegram.execApprovals.approvers; also shows buttons for command approvals)`,
                            });
                            break;
                        }
                        console.log("  That isn't a numeric Telegram user ID.");
                    }
                }
                else {
                    console.log("  Set an approver for your chat channel (channels.<channel>.execApprovals or approvals.plugin; see OpenClaw's exec approvals docs).");
                }
            }
        }
        // 7c. Shell guard
        console.log("\nShell guard. An agent with a shell can skip these tools with plain git push, curl and the token, or tea,\n" +
            "and skip every rule above with them. The guard stops shell commands that push with git, call this server,\n" +
            "run tea, or read the token or SSH key.  block = refuse them,  ask = ask you first,  off = allow them.");
        for (;;) {
            const m = (await ask("Shell guard (block/ask/off)", prev.shellGuard || "block")).toLowerCase();
            if (SHELL_GUARD_MODES.includes(m)) {
                cfg.shellGuard = m;
                break;
            }
            console.log("  Type block, ask or off.");
        }
        if (cfg.shellGuard !== "off") {
            const hits = full ? findGiteaScripts(workspaceDirs(full), cfg) : [];
            const fresh = hits.filter((h) => !(cfg.guardPatterns ?? []).includes(h.pattern));
            if (fresh.length) {
                console.log("  These scripts in agent workspaces name the Gitea server or the token, so running them would skip the plugin:");
                for (const h of fresh)
                    console.log(`    ${h.file}`);
            }
            const suggested = [...new Set([...(cfg.guardPatterns ?? []), ...fresh.map((h) => h.pattern)])];
            const a = await ask("  Also guard commands that mention these names (comma-separated, '-' for none)", suggested.join(",") || "-");
            cfg.guardPatterns = a === "-" ? [] : [...new Set(a.split(",").map((x) => x.trim()).filter(Boolean))];
            console.log(`  The guard watches for ${guardHosts({ ...cfg, guardExtraHosts: [] }).join(" and ")}.`);
            const extra = await ask("  Other names or addresses that reach Gitea directly, e.g. its own host behind a proxy (comma-separated, '-' for none)", (cfg.guardExtraHosts ?? []).join(",") || "-");
            cfg.guardExtraHosts = extra === "-" ? [] : [...new Set(extra.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean))];
            if (teaHasLogin(cfg)) {
                console.log("  Note: tea has its own saved login for this server (~/.config/tea/config.yml). The guard blocks tea, but you may want to run \"tea logout\".");
            }
        }
        // 7d. PR offers, automated runs, approvals
        console.log("\nPR offers. When the agent changes files that belong in a repo on this server (in its workspace or a clone)\n" +
            "and they aren't in a PR, it offers you a PR once, the way a coding assistant would.");
        for (;;) {
            const m = (await ask("PR offers (ask/off)", prev.offerPrs || "ask")).toLowerCase();
            if (OFFER_MODES.includes(m)) {
                cfg.offerPrs = m;
                break;
            }
            console.log("  Type ask or off.");
        }
        if (cfg.offerPrs === "ask") {
            const wsRepos = [];
            if (full) {
                for (const d of workspaceDirs(full)) {
                    const r = await giteaRepoOfDir(expandHome(d), guardHosts(cfg));
                    if (r) {
                        wsRepos.push(r.toLowerCase());
                        console.log(`  The agent workspace ${d} is a clone of ${r}.`);
                    }
                }
                if (wsRepos.length)
                    console.log("  If a backup job already pushes it, skip it here, or every memory edit would bring a PR offer.");
            }
            const def = [...new Set([...(prev.offerSkipRepos ?? []), ...wsRepos])];
            const a = await ask("  Repos never to offer PRs for (owner/repo, comma-separated, '-' for none)", def.join(",") || "-");
            cfg.offerSkipRepos = a === "-" ? [] : [...new Set(a.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean))];
        }
        console.log("\nAutomated runs (cron jobs, heartbeats) have nobody to ask.  pr = they put their changes in PRs without asking,\n" +
            "but never push to a default branch, create repos or close PRs, within daily limits.\n" +
            "off = they can read Gitea but not change it.");
        for (;;) {
            const m = (await ask("Automated runs (pr/off)", prev.automation || "pr")).toLowerCase();
            if (AUTOMATION_MODES.includes(m)) {
                cfg.automation = m;
                break;
            }
            console.log("  Type pr or off.");
        }
        if (cfg.automation === "pr") {
            for (;;) {
                const c = cfg.dailyCaps;
                const a = await ask("  Daily limits per agent for automated runs: PRs,issues,comments", `${c.prs},${c.issues},${c.comments}`);
                const n = a.split(",").map((x) => Number(x.trim()));
                if (n.length === 3 && n.every((x) => Number.isInteger(x) && x >= 0)) {
                    cfg.dailyCaps = { prs: n[0], issues: n[1], comments: n[2] };
                    break;
                }
                console.log("  Give three whole numbers, e.g. 5,10,30.");
            }
        }
        for (;;) {
            const a = await ask("Minutes an approval request waits for your answer", String(Math.round((prev.approvalTimeoutMs || defaults().approvalTimeoutMs) / 60_000)));
            const n = Number(a);
            if (Number.isFinite(n) && n >= 0.5 && n <= 60) {
                cfg.approvalTimeoutMs = Math.round(n * 60_000);
                break;
            }
            console.log("  Give a number of minutes from 0.5 to 60.");
        }
        // 7e. Write-ups of system changes
        console.log("\nWrite-ups of system changes. When the agent changes a server, VM, container, service or network setting,\n" +
            "it offers to record it in a docs repo: one entry per change, one PR per changed thing per day.\n" +
            "Repos say what they cover in an \"## Agent docs\" section of their AGENTS.md (setup can add one). Only your own account's repos count, plus any listed in docsTrust.");
        for (;;) {
            const m = (await ask("Write-ups of system changes (ask/off)", prev.docsOffer || "ask")).toLowerCase();
            if (OFFER_MODES.includes(m)) {
                cfg.docsOffer = m;
                break;
            }
            console.log("  Type ask or off.");
        }
        if (cfg.docsOffer === "ask") {
            const book = new RouteBook(() => parseConfig(cfg), () => gapi);
            const { routes } = await book.routes(true).catch(() => ({ routes: [] }));
            const fromRepos = routes.filter((r) => r.source === "agents.md");
            if (fromRepos.length) {
                console.log("  Repos with an Agent docs section:");
                for (const r of fromRepos)
                    console.log(`    ${r.repo.padEnd(32)} covers ${r.covers.join(", ") || "(nothing listed)"}`);
            }
            else {
                console.log("  No repo has an Agent docs section yet.");
            }
            for (;;) {
                const a = await ask("  Default docs repo, used when no section matches (owner/repo, '-' to ask each time)", prev.defaultDocsRepo || "-");
                if (a === "-") {
                    cfg.defaultDocsRepo = "";
                    break;
                }
                const full = a.includes("/") ? a : `${cfg.owner}/${a}`;
                if (all.some((r) => String(r.full_name).toLowerCase() === full.toLowerCase())) {
                    cfg.defaultDocsRepo = all.find((r) => String(r.full_name).toLowerCase() === full.toLowerCase()).full_name;
                    break;
                }
                console.log(`  Not found: ${full}`);
            }
            cfg.docsPath = await ask("  Changelog path ({thing} = the server or service name)", prev.docsPath || defaults().docsPath);
            for (;;) {
                const o = (await ask("  New entries go (newest-first/oldest-first)", prev.docsOrder || "newest-first")).toLowerCase();
                if (DOCS_ORDERS.includes(o)) {
                    cfg.docsOrder = o;
                    break;
                }
                console.log("  Type newest-first or oldest-first.");
            }
        }
        // 8. Save
        const final = parseConfig(cfg);
        const direct = Object.entries(final.repoRules).filter(([, r]) => r === "direct-push").map(([k]) => k);
        console.log(`\nSummary\n  server   ${final.baseUrl}\n  account  ${final.owner}\n  token    ${final.tokenFile}\n` +
            `  ssh      ${final.sshUser}@${final.sshHost}:${final.sshPort} key ${final.sshKeyFile || "(ssh default)"}\n` +
            `  author   ${final.authorName} <${final.authorEmail}>\n  branches ${final.branchPrefix}*\n  workdir  ${final.workdir}\n` +
            `  direct-push repos: ${direct.length ? direct.join(", ") : "(none)"}\n` +
            `  shell guard ${final.shellGuard}${final.guardPatterns.length ? ` (also: ${final.guardPatterns.join(", ")})` : ""}` +
            `${final.guardExtraHosts.length ? `\n  extra guarded hosts: ${final.guardExtraHosts.join(", ")}` : ""}` +
            `\n  PR offers ${final.offerPrs}${final.offerPrs === "ask" && final.offerSkipRepos.length ? ` (not for ${final.offerSkipRepos.join(", ")})` : ""}\n  automated runs ${final.automation}` +
            (final.automation === "pr" ? ` (per agent per day: ${final.dailyCaps.prs} PRs, ${final.dailyCaps.issues} issues, ${final.dailyCaps.comments} comments)` : "") +
            `\n  approvals wait ${final.approvalTimeoutMs / 60_000} min` +
            `\n  write-ups of system changes ${final.docsOffer}${final.docsOffer === "ask" ? ` (default docs repo ${final.defaultDocsRepo || "none: ask"}, ${final.docsPath}, ${final.docsOrder})` : ""}` +
            (changes.length ? `\nOther OpenClaw settings to change:\n${changes.map((c) => `  - ${c.note}`).join("\n")}` : ""));
        if (!(await yes("Save?", true))) {
            console.log("Nothing saved.");
            return;
        }
        await saveConfig(api, final, changes);
        console.log(`Saved to plugins.entries.${PLUGIN_ID}.config${changes.length ? ` and ${changes.length} other setting(s)` : ""}. ` +
            `Run "openclaw gitea doctor" to check everything.`);
        if (final.docsOffer === "ask" && final.defaultDocsRepo) {
            const { text } = await gapi.getText(`/repos/${final.defaultDocsRepo}/raw/AGENTS.md`, 100_000).catch(() => ({ text: "" }));
            if (!parseAgentDocs(text) && (await yes(`Add an "## Agent docs" section to ${final.defaultDocsRepo}'s AGENTS.md? It opens a PR for you to merge`, true))) {
                const covers = await ask("  Names of the servers, VMs and services it covers (comma-separated, wildcards like web-* allowed, or 'everything')", "everything");
                try {
                    const url = await proposeAgentDocs(final, gapi, token, final.defaultDocsRepo, covers);
                    console.log(`  Opened: ${url}`);
                }
                catch (e) {
                    console.log(`  Couldn't open the PR: ${e.message}`);
                }
            }
        }
    }
    finally {
        rl.close();
    }
}
/** The "## Agent docs" section for a repo's AGENTS.md. */
export function agentDocsSection(purpose, covers, changelog) {
    return ("## Agent docs\n\n" +
        "Where AI agents write up changes they make to systems. Read by the OpenClaw gitea plugin and any agent that reads AGENTS.md.\n\n" +
        `- Purpose: ${purpose}\n` +
        `- Covers: ${covers}\n` +
        `- Changelog: ${changelog}\n`);
}
/** Open a PR that adds an Agent docs section to a repo's AGENTS.md. Returns the PR URL. */
export async function proposeAgentDocs(cfg, gapi, token, repo, covers) {
    const info = await gapi.repo(repo);
    const co = await checkout(cfg, repo, "agent-docs-section", info.default_branch, "pr-only");
    const existing = readInside(co.dir, "AGENTS.md")?.toString("utf8") ?? "";
    if (parseAgentDocs(existing))
        throw new Error("AGENTS.md already has an Agent docs section on that branch.");
    const purpose = String(info.description || "").trim() || "Notes and change logs";
    const section = agentDocsSection(purpose, covers.trim() || "everything", cfg.docsPath);
    const next = existing.trim() ? `${existing.replace(/\s*$/, "")}\n\n${section}` : `# AGENTS.md\n\nInstructions for AI agents working with this repo.\n\n${section}`;
    writeInside(co.dir, "AGENTS.md", next);
    await commit(cfg, co.dir, "AGENTS.md: say where agents write up system changes", ["AGENTS.md"], [token]);
    await push(cfg, co.dir);
    const pr = await gapi.post(`/repos/${repo}/pulls`, {
        head: co.branch,
        base: info.default_branch,
        title: "AGENTS.md: Agent docs section",
        body: "Adds an \"## Agent docs\" section so agents know which servers and services this repo covers and where their changelogs go.\n\nOpened by `openclaw gitea setup`.",
    });
    return pr.html_url;
}
// ---------------------------------------------------------------- doctor
/**
 * The token's own scopes, from GET /token (newer than Gitea 1.21). Older
 * servers don't have it: say so instead of guessing. Never shows the token.
 */
export async function tokenScopeLines(gapi) {
    try {
        const t = await gapi.get("/token");
        return scopeReport(t?.scopes).lines;
    }
    catch (e) {
        if (e instanceof GiteaHttpError && (e.status === 404 || e.status === 405)) {
            return [{ level: "OK", text: "token scopes: not shown (this Gitea version can't report them)" }];
        }
        return [{ level: "WARN", text: `token scopes: couldn't read them (${e.message.slice(0, 120)})` }];
    }
}
export async function runDoctor(api) {
    let failures = 0;
    const line = (status, what) => {
        if (status === "FAIL")
            failures++;
        console.log(`${status}  ${what}`);
    };
    console.log(`openclaw gitea plugin ${pluginVersion()}`);
    let cfg;
    try {
        cfg = parseConfig(currentRaw(api));
        line("OK  ", `config: ${cfg.owner} on ${cfg.baseUrl}`);
    }
    catch (e) {
        line("FAIL", `config: ${e.message}`);
        return failures;
    }
    const mode = tokenFileMode(cfg);
    if (mode === null)
        line("FAIL", `token file ${cfg.tokenFile} can't be read`);
    else if ((mode & 0o077) !== 0)
        line("WARN", `token file ${cfg.tokenFile} is mode ${mode.toString(8)}; run chmod 600`);
    else
        line("OK  ", `token file ${cfg.tokenFile} (mode 600)`);
    let token = "";
    try {
        token = readToken(cfg);
    }
    catch (e) {
        line("FAIL", e.message);
    }
    const gapi = new GiteaApi(cfg, token);
    try {
        const vl = versionLine(await gapi.version());
        line(vl.level === "OK" ? "OK  " : "WARN", `server reachable: ${vl.text}`);
    }
    catch (e) {
        line("FAIL", `server: ${e.message}`);
    }
    for (const l of await tokenScopeLines(gapi))
        line(l.level === "OK" ? "OK  " : "WARN", l.text);
    let firstRepo = "";
    try {
        const repos = await gapi.allRepos();
        const mine = repos.filter((r) => String(r.owner?.login ?? "").toLowerCase() === cfg.owner.toLowerCase());
        firstRepo = mine[0]?.full_name ?? "";
        if (mine.length)
            line("OK  ", `token works: ${mine.length} repo(s) of ${cfg.owner}`);
        else
            line("FAIL", `token works but sees no repos of ${cfg.owner}`);
        const known = new Set(Object.keys(cfg.repoRules));
        const fresh = mine.filter((r) => !known.has(r.full_name.toLowerCase())).map((r) => r.name);
        if (fresh.length)
            line("WARN", `repos added since setup (pr-only until setup is rerun): ${fresh.join(", ")}`);
    }
    catch (e) {
        line("FAIL", `token: ${e.message}`);
    }
    try {
        const v = (await git(cfg, ["--version"])).stdout.trim();
        line("OK  ", v);
    }
    catch (e) {
        line("FAIL", `git: ${e.message}`);
    }
    if (cfg.sshKeyFile && !fs.existsSync(expandHome(cfg.sshKeyFile)))
        line("FAIL", `SSH key ${cfg.sshKeyFile} not found`);
    if (firstRepo) {
        try {
            await git(cfg, ["ls-remote", "--heads", remoteUrl(cfg, firstRepo)], undefined, 30_000);
            line("OK  ", `git over SSH works (${firstRepo})`);
        }
        catch (e) {
            line("FAIL", `git over SSH: ${e.message}`);
        }
    }
    line(/^[^\s@]+@[^\s@]+$/.test(cfg.authorEmail) ? "OK  " : "FAIL", `commit author: ${cfg.authorName} <${cfg.authorEmail}>`);
    line("OK  ", `copy_in: ${cfg.copyShared.length ? `shared folders ${cfg.copyShared.join(", ")}` : "no shared hand-off folder"}; limits ${cfg.copyLimits.files} files, ${(cfg.copyLimits.fileBytes / 1_000_000).toFixed(cfg.copyLimits.fileBytes < 1_000_000 ? 1 : 0)} MB/file, ${(cfg.copyLimits.totalBytes / 1_000_000).toFixed(0)} MB total`);
    try {
        const wd = expandHome(cfg.workdir);
        fs.mkdirSync(wd, { recursive: true });
        fs.accessSync(wd, fs.constants.W_OK);
        const owners = fs.readdirSync(wd).filter((d) => fs.statSync(path.join(wd, d)).isDirectory());
        const count = owners.reduce((n, o) => n + fs.readdirSync(path.join(wd, o)).length, 0);
        line("OK  ", `workdir ${cfg.workdir} writable, ${count} checkout(s)`);
    }
    catch (e) {
        line("FAIL", `workdir: ${e.message}`);
    }
    // Agent access
    const full = fullConfig(api);
    if (!full) {
        line("WARN", "can't read the OpenClaw config; tool lists and approvals not checked");
    }
    else {
        const scopes = toolScopes(full, TOOL_NAMES, PLUGIN_ID);
        const problems = scopes.filter((s) => s.status !== "ok");
        if (!problems.length)
            line("OK  ", `gitea tools allowed by every tool policy (${scopes.length} checked)`);
        for (const s of problems) {
            if (s.status === "denied")
                line("WARN", `${s.label}: deny list removes the gitea tools (${s.names.join(", ")})`);
            else if (s.status === "hidden")
                line("WARN", `${s.label}: tool allow-list leaves out ${s.names.length} gitea tool(s); rerun setup to add them`);
            else
                line("WARN", `${s.label}: tool profile may leave out the gitea tools; rerun setup to add them to alsoAllow`);
        }
        const routes = approvalRoutes(full);
        if (routes.length)
            line("OK  ", `approvals answered via ${routes.join(", ")}`);
        else
            line("WARN", "no chat approver: actions that need approval are refused when asked from a chat; rerun setup");
    }
    if (cfg.shellGuard === "off")
        line("WARN", "shell guard off: agents can reach Gitea with plain git, curl or tea");
    else {
        line("OK  ", `shell guard ${cfg.shellGuard}: ${guardHosts(cfg).join(", ")}${cfg.guardPatterns.length ? `; also ${cfg.guardPatterns.join(", ")}` : ""}`);
    }
    if (teaHasLogin(cfg))
        line("WARN", "tea has its own saved login for this server (~/.config/tea/config.yml)");
    line("OK  ", `PR offers ${cfg.offerPrs}${cfg.offerPrs === "ask" && cfg.offerSkipRepos.length ? ` (not for ${cfg.offerSkipRepos.join(", ")})` : ""}; automated runs ${cfg.automation}` +
        (cfg.automation === "pr" ? ` (per agent per day: ${cfg.dailyCaps.prs} PRs, ${cfg.dailyCaps.issues} issues, ${cfg.dailyCaps.comments} comments)` : "") +
        `; approvals wait ${cfg.approvalTimeoutMs / 60_000} min`);
    if (cfg.docsOffer === "ask") {
        const book = new RouteBook(() => cfg, () => gapi);
        const { routes } = await book.routes(true).catch(() => ({ routes: [] }));
        const fromRepos = routes.filter((r) => r.source === "agents.md");
        const names = fromRepos.slice(0, 5).map((r) => r.repo).join(", ") + (fromRepos.length > 5 ? ", ..." : "");
        line("OK  ", `write-ups of system changes on: ${fromRepos.length} repo(s) with an Agent docs section${fromRepos.length ? ` (${names})` : ""}`);
        if (book.skipped > 0)
            line("WARN", `skipped ${book.skipped} repos (scan budget)`);
        line("OK  ", `Agent docs sections count only from ${cfg.owner}'s repos${cfg.docsTrust.length ? ` and ${cfg.docsTrust.join(", ")}` : ""} (docsTrust adds others)`);
        for (const r of [...(cfg.defaultDocsRepo ? [cfg.defaultDocsRepo] : []), ...cfg.docsRoutes.map((x) => x.repo)]) {
            try {
                await gapi.repo(r.includes("/") ? r : `${cfg.owner}/${r}`);
                line("OK  ", `docs repo ${r} reachable`);
            }
            catch (e) {
                line("FAIL", `docs repo ${r}: ${e.message}`);
            }
        }
        if (!fromRepos.length && !cfg.defaultDocsRepo && !cfg.docsRoutes.length) {
            line("WARN", "no docs repo: no AGENTS.md has an Agent docs section and no default is set, so the agent asks where each write-up goes");
        }
    }
    else {
        line("OK  ", "write-ups of system changes: reminders off");
    }
    const today = todaysActions(cfg);
    line("OK  ", `action log ${logPath(cfg)}: ${today.length} write action(s) today${today.some((e) => !e.ok) ? `, ${today.filter((e) => !e.ok).length} failed` : ""}`);
    for (const c of await checkoutStates(cfg)) {
        const what = [c.unpushed ? `${c.unpushed} unpushed commit(s)` : "", c.dirty ? `${c.dirty} uncommitted change(s)` : ""].filter(Boolean).join(" and ");
        line("WARN", `checkout ${c.repo} (${c.branch}) has ${what}: ${c.dir}`);
    }
    console.log(failures ? `\n${failures} problem(s) found.` : "\nAll checks passed.");
    return failures;
}
// ---------------------------------------------------------------- CLI wiring
export function registerGiteaCli(program, api) {
    const cmd = program.command("gitea").description("Set up and check the Gitea plugin");
    cmd
        .command("setup")
        .description("Ask for the Gitea server, account, token, SSH and repo rules, and save them")
        .action(async () => {
        await runSetup(api);
    });
    cmd
        .command("doctor")
        .description("Check that the saved Gitea settings work")
        .action(async () => {
        const failures = await runDoctor(api);
        if (failures)
            process.exitCode = 1;
    });
}
