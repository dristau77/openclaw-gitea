import * as fs from "node:fs";
import * as path from "node:path";
import { expandHome } from "./config.js";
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
/** Successful uses of `tool` today by this agent in automated runs. */
export function automatedCountToday(cfg, run, tool, now = new Date()) {
    return todaysActions(cfg, now).filter((e) => e.ok && e.tool === tool && e.agent === run.agentId && e.trigger !== "user" && e.trigger !== "manual").length;
}
