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
/** Creations of `op` reserved today by this agent in automated runs. */
export function opsToday(cfg, run, op, now = new Date()) {
    return todaysActions(cfg, now).filter((e) => automatedEntry(e, run) && e.op === op).length;
}
/**
 * Reserve one creation before the request that makes it. Synchronous on
 * purpose: the count and the append happen in one turn of the event loop, so
 * two tool calls running at once can't both take the last unit of a limit.
 * Returns null when reserved, or the reason it was refused.
 *
 * Only automated runs have limits; for others this records nothing and allows.
 */
export function reserveOp(cfg, run, tool, repo, op, automated, now = new Date()) {
    if (!automated)
        return null;
    const capName = OP_CAP[op];
    const limit = cfg.dailyCaps[capName];
    const used = opsToday(cfg, run, op, now);
    if (used >= limit) {
        return `Daily limit reached: automated runs of agent ${run.agentId || "(unknown)"} may create ${limit} ${capName} a day, from any gitea tool, and ${used} were made today. Nothing was created. Report it instead; the owner can raise dailyCaps.${capName} in setup.`;
    }
    // Unlike logAction, a reservation that can't be written refuses the
    // creation: an unrecorded one would not count against the limit.
    try {
        const file = logPath(cfg);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const line = JSON.stringify({ ts: now.toISOString(), agent: run.agentId, trigger: run.trigger, session: run.sessionId, tool, repo, ok: true, result: "reserved", op });
        fs.appendFileSync(file, line + "\n", { mode: 0o600 });
    }
    catch (e) {
        return `Couldn't record the daily-limit entry in the action log (${String(e.message ?? e).slice(0, 80)}); nothing was created.`;
    }
    return null;
}
