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
  /**
   * A creation budget entry: written right before a tool creates a PR, issue or
   * comment, whichever tool it is. It counts against the daily limit whether
   * the request then works or not (never refunded).
   */
  op?: CreateOp;
}

/** Things that count against the daily limits of automated runs. */
export type CreateOp = "pr_created" | "issue_created" | "comment_created";

/** The dailyCaps key for each operation. */
export const OP_CAP = { pr_created: "prs", issue_created: "issues", comment_created: "comments" } as const;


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

function automatedEntry(e: ActionEntry, run: RunInfo): boolean {
  return e.agent === run.agentId && e.trigger !== "user" && e.trigger !== "manual";
}

/** Creations of `op` reserved today by this agent in automated runs. */
export function opsToday(cfg: GiteaConfig, run: RunInfo, op: CreateOp, now = new Date()): number {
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
export function reserveOp(
  cfg: GiteaConfig,
  run: RunInfo,
  tool: string,
  repo: string,
  op: CreateOp,
  automated: boolean,
  now = new Date(),
): string | null {
  if (!automated) return null;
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
  } catch (e) {
    return `Couldn't record the daily-limit entry in the action log (${String((e as Error).message ?? e).slice(0, 80)}); nothing was created.`;
  }
  return null;
}
