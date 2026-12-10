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

/*
 * The daily limits are kept apart from the action log: one small file per
 * local day, <workdir>/quota/YYYY-MM-DD.jsonl, that is never rotated or
 * trimmed during its day. (Until 0.5.0 they were counted from actions.jsonl,
 * which is renamed to actions.jsonl.1 past 5 MB; a same-day rotation reset the
 * count.) Files older than a week are removed.
 */
const QUOTA_KEEP_DAYS = 7;

function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function quotaPath(cfg: GiteaConfig, now = new Date()): string {
  return path.join(expandHome(cfg.workdir), "quota", `${localDay(now)}.jsonl`);
}

/** Today's reservations, or null when the record exists but can't be read. */
function quotaEntries(cfg: GiteaConfig, now: Date): ActionEntry[] | null {
  let text: string;
  try {
    text = fs.readFileSync(quotaPath(cfg, now), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? [] : null;
  }
  const out: ActionEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as ActionEntry);
    } catch {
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
export function opsToday(cfg: GiteaConfig, run: RunInfo, op: CreateOp, now = new Date()): number {
  const entries = quotaEntries(cfg, now);
  if (entries === null) return Number.POSITIVE_INFINITY;
  const damaged = entries.filter((e) => e.result === "damaged" && !e.op).length;
  const fromQuota = entries.filter((e) => automatedEntry(e, run) && e.op === op).length + damaged;
  const fromLog = todaysActions(cfg, now).filter((e) => automatedEntry(e, run) && e.op === op).length;
  return Math.max(fromQuota, fromLog);
}

function pruneQuota(cfg: GiteaConfig, now: Date): void {
  try {
    const dir = path.dirname(quotaPath(cfg, now));
    const cutoff = localDay(new Date(now.getTime() - QUOTA_KEEP_DAYS * 24 * 3600_000));
    for (const name of fs.readdirSync(dir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (m && m[1] < cutoff) fs.rmSync(path.join(dir, name), { force: true });
    }
  } catch {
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
  } catch (e) {
    return `Couldn't record the daily-limit entry (${String((e as Error).message ?? e).slice(0, 80)}); nothing was created.`;
  }
  logAction(cfg, entry, [], now); // the audit trail, as before (best effort)
  pruneQuota(cfg, now);
  return null;
}
