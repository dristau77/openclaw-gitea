import * as fs from "node:fs";
import * as path from "node:path";
import { type GiteaConfig, expandHome } from "./config.js";
import type { RunInfo } from "./runctx.js";

/**
 * One JSON line per write action, in <workdir>/actions.jsonl. It records who did what
 * where, never file contents or the token. The daily caps for automated runs count it.
 */

export interface ActionEntry {
  /** ISO time */
  ts: string;
  agent: string;
  trigger: string;
  session: string;
  tool: string;
  repo: string;
  ok: boolean;
  /** First line of the result or the error, shortened. */
  result: string;
  /** PR or issue number, branch, commit... when the tool returned one. */
  ref?: string;
}

const MAX_BYTES = 5 * 1024 * 1024;

export function logPath(cfg: GiteaConfig): string {
  return path.join(expandHome(cfg.workdir), "actions.jsonl");
}

function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join("<token>");
  return out;
}

/** Append one entry. Never throws: a log problem must not fail the action itself. */
export function logAction(cfg: GiteaConfig, entry: Omit<ActionEntry, "ts">, secrets: string[] = [], now = new Date()): void {
  try {
    const file = logPath(cfg);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      /* no log yet */
    }
    const line = JSON.stringify({ ts: now.toISOString(), ...entry, result: entry.result.replace(/\s+/g, " ").slice(0, 300) });
    fs.appendFileSync(file, redact(line, secrets) + "\n", { mode: 0o600 });
  } catch {
    /* ignore */
  }
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Today's entries (local time). */
export function todaysActions(cfg: GiteaConfig, now = new Date()): ActionEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(logPath(cfg), "utf8");
  } catch {
    return [];
  }
  const out: ActionEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as ActionEntry;
      if (sameLocalDay(new Date(e.ts), now)) out.push(e);
    } catch {
      /* skip a damaged line */
    }
  }
  return out;
}

/** Successful uses of `tool` today by this agent in automated runs. */
export function automatedCountToday(cfg: GiteaConfig, run: RunInfo, tool: string, now = new Date()): number {
  return todaysActions(cfg, now).filter(
    (e) => e.ok && e.tool === tool && e.agent === run.agentId && e.trigger !== "user" && e.trigger !== "manual",
  ).length;
}
