import * as fs from "node:fs";
import * as path from "node:path";
import { expandHome } from "./config.js";
/** The dailyCaps key for each operation. */
export const OP_CAP = { pr_created: "prs", issue_created: "issues", comment_created: "comments" };
const MAX_BYTES = 5 * 1024 * 1024;
export function logPath(cfg) {
    return path.join(expandHome(cfg.workdir), "actions.jsonl");
}
function redact(text, secrets) {
    let out = text;
    for (const s of secrets)
        if (s && s.length >= 8)
            out = out.split(s).join("<token>");
    return out;
}
/** Append one entry. Never throws: a log problem must not fail the action itself. */
export function logAction(cfg, entry, secrets = [], now = new Date()) {
    try {
        const file = logPath(cfg);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        try {
            if (fs.statSync(file).size > MAX_BYTES)
                fs.renameSync(file, `${file}.1`);
        }
        catch {
            /* no log yet */
        }
        const line = JSON.stringify({ ts: now.toISOString(), ...entry, result: entry.result.replace(/\s+/g, " ").slice(0, 300) });
        fs.appendFileSync(file, redact(line, secrets) + "\n", { mode: 0o600 });
    }
    catch {
        /* ignore */
    }
}
function sameLocalDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
/** Today's entries (local time). */
export function todaysActions(cfg, now = new Date()) {
    let text;
    try {
        text = fs.readFileSync(logPath(cfg), "utf8");
    }
    catch {
        return [];
    }
    const out = [];
    for (const line of text.split("\n")) {
        if (!line.trim())
            continue;
        try {
            const e = JSON.parse(line);
            if (sameLocalDay(new Date(e.ts), now))
                out.push(e);
        }
        catch {
            /* skip a damaged line */
        }
    }
    return out;
}
function automatedEntry(e, run) {
    return e.agent === run.agentId && e.trigger !== "user" && e.trigger !== "manual";
}
/*
 * The daily limits are kept apart from the action log: one small file per
 * local day, <workdir>/quota/YYYY-MM-DD.jsonl, that is never rotated or
 * trimmed during its day. (Until 0.5.0 they were counted from actions.jsonl,
 * which is renamed to actions.jsonl.1 past 5 MB; a same-day rotation reset the
 * count.) Files older than a week are removed.
 */
const QUOTA_KEEP_DAYS = 7;
function localDay(d) {
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
export function quotaPath(cfg, now = new Date()) {
    return path.join(expandHome(cfg.workdir), "quota", `${localDay(now)}.jsonl`);
}
/** Today's reservations, or null when the record exists but can't be read. */
function quotaEntries(cfg, now) {
    let text;
    try {
        text = fs.readFileSync(quotaPath(cfg, now), "utf8");
    }
    catch (e) {
        return e?.code === "ENOENT" ? [] : null;
    }
    const out = [];
    for (const line of text.split("\n")) {
        if (!line.trim())
            continue;
        try {
            out.push(JSON.parse(line));
        }
        catch {
            // A damaged line still took a unit: count it rather than lose it.
            out.push({ ts: "", agent: "", trigger: "", session: "", tool: "", repo: "", ok: false, result: "damaged", op: undefined });
        }
    }
    return out;
}
/**
 * Creations of `op` reserved today by this agent in automated runs. Infinity
 * when today's record can't be read: an unknown count never reads as zero.
 * Reservations a 0.5.0 install made in the action log earlier the same day
 * still count (the larger of the two counts), so an upgrade doesn't reset it.
 */
export function opsToday(cfg, run, op, now = new Date()) {
    const entries = quotaEntries(cfg, now);
    if (entries === null)
        return Number.POSITIVE_INFINITY;
    const damaged = entries.filter((e) => e.result === "damaged" && !e.op).length;
    const fromQuota = entries.filter((e) => automatedEntry(e, run) && e.op === op).length + damaged;
    const fromLog = todaysActions(cfg, now).filter((e) => automatedEntry(e, run) && e.op === op).length;
    return Math.max(fromQuota, fromLog);
}
function pruneQuota(cfg, now) {
    try {
        const dir = path.dirname(quotaPath(cfg, now));
        const cutoff = localDay(new Date(now.getTime() - QUOTA_KEEP_DAYS * 24 * 3600_000));
        for (const name of fs.readdirSync(dir)) {
            const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
            if (m && m[1] < cutoff)
                fs.rmSync(path.join(dir, name), { force: true });
        }
    }
    catch {
        /* best effort */
    }
}
/**
 * Reserve one creation before the request that makes it. Synchronous on
 * purpose: the count and the append happen in one turn of the event loop, so
 * two tool calls in the gateway (the one process that runs the tools) can't
 * both take the last unit of a limit. Returns null when reserved, or the
 * reason it was refused. Fails closed: a record that can't be read or written
 * refuses the creation.
 *
 * Only automated runs have limits; for others this records nothing and allows.
 */
export function reserveOp(cfg, run, tool, repo, op, automated, now = new Date()) {
    if (!automated)
        return null;
    const capName = OP_CAP[op];
    const limit = cfg.dailyCaps[capName];
    const used = opsToday(cfg, run, op, now);
    if (!Number.isFinite(used)) {
        return `Couldn't read today's daily-limit record (${quotaPath(cfg, now)}); nothing was created. Ask the owner to check that file.`;
    }
    if (used >= limit) {
        return `Daily limit reached: automated runs of agent ${run.agentId || "(unknown)"} may create ${limit} ${capName} a day, from any gitea tool, and ${used} were made today. Nothing was created. Report it instead; the owner can raise dailyCaps.${capName} in setup.`;
    }
    // Unlike logAction, a reservation that can't be written refuses the
    // creation: an unrecorded one would not count against the limit.
    const entry = { agent: run.agentId, trigger: run.trigger, session: run.sessionId, tool, repo, ok: true, result: "reserved", op };
    try {
        const file = quotaPath(cfg, now);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.appendFileSync(file, JSON.stringify({ ts: now.toISOString(), ...entry }) + "\n", { mode: 0o600 });
    }
    catch (e) {
        return `Couldn't record the daily-limit entry (${String(e.message ?? e).slice(0, 80)}); nothing was created.`;
    }
    logAction(cfg, entry, [], now); // the audit trail, as before (best effort)
    pruneQuota(cfg, now);
    return null;
}
