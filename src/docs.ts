import { enc, type GiteaApi } from "./api.js";
import { type DocsOrder, type GiteaConfig, fullName } from "./config.js";
import { type Finding, thingSlug } from "./changes.js";
import { DATA_RULE, noteWithData } from "./promptdata.js";

/**
 * Docs routing: where the write-up of a system change goes.
 *
 * Each repo can say what it covers in its own AGENTS.md, in a section like
 *
 *   ## Agent docs
 *   - Purpose: notes and change logs for the lab
 *   - Covers: web-01, db-*, *.lab.example
 *   - Changelog: {thing}/changelog.md
 *
 * Other agents read AGENTS.md too, so they all route the same way. Owners who don't
 * want that in their repos can keep routes in the plugin config instead.
 *
 * Trust: AGENTS.md is read only from repos of the configured owner, repos listed in
 * docsTrust, the default docs repo and repos named in docsRoutes. Being visible to the
 * token is not enough, so someone else's repo can't claim your systems.
 *
 * Order: config routes (exact, then wildcard, in config order), then AGENTS.md routes
 * (exact, then the most specific wildcard), then the default docs repo, then ask. When
 * two AGENTS.md repos claim a thing equally, nothing is picked: the agent asks.
 */

export interface DocsRouteInfo {
  /** "owner/repo" */
  repo: string;
  purpose: string;
  covers: string[];
  /** Path template; {thing} is replaced. */
  path: string;
  source: "agents.md" | "config" | "default" | "given";
}

const SECTION = /^##\s+agent docs\s*$/im;

/** Total bytes of AGENTS.md read per docs-route refresh (4 readers at a time,
 *  100 KB max per file). Once spent, the remaining repos are skipped and the
 *  count is reported by `openclaw gitea doctor`. */
export const DOCS_SCAN_BUDGET = 2_000_000;
/** The per-file read cap for AGENTS.md during a docs-route refresh. */
export const DOCS_PER_FILE = 100_000;

/** The "## Agent docs" section of an AGENTS.md, or null. */
export function parseAgentDocs(markdown: string): { purpose: string; covers: string[]; path: string } | null {
  const text = markdown.replace(/\r/g, "");
  const m = SECTION.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const end = rest.search(/^#{1,2}\s/m);
  const body = end >= 0 ? rest.slice(0, end) : rest;
  let purpose = "";
  let covers: string[] = [];
  let p = "";
  for (const line of body.split("\n")) {
    const kv = line.match(/^\s*[-*]\s*(?:\*\*)?([A-Za-z ]+?):?(?:\*\*)?:?\s+(.+)$/);
    if (!kv) continue;
    const key = kv[1].trim().toLowerCase();
    const val = kv[2].trim().replace(/^`|`$/g, "");
    if (key === "purpose") purpose = val;
    else if (key === "covers") covers = val.split(",").map((x) => x.trim().replace(/^`|`$/g, "")).filter(Boolean);
    else if (key === "changelog" || key === "path" || key === "changelog path") p = val;
  }
  return { purpose, covers, path: p };
}

/** Case-insensitive match with * and ? wildcards. "everything" and "*" match all. */
export function globMatch(pattern: string, name: string): boolean {
  const pat = pattern.trim().toLowerCase();
  if (!pat) return false;
  if (pat === "*" || pat === "everything" || pat === "all") return true;
  const re = new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  return re.test(name.trim().toLowerCase());
}

function isWild(c: string): boolean {
  return /[*?]/.test(c) || /^(everything|all)$/i.test(c.trim());
}

/** How specific a wildcard is: its literal characters. "*" and "everything" are 0. */
function specificity(c: string): number {
  return /^(everything|all)$/i.test(c.trim()) ? 0 : c.replace(/[*?]/g, "").length;
}

export interface RoutePick {
  route: DocsRouteInfo | null;
  /** Repos that claim the thing equally in their AGENTS.md; the owner must choose. */
  conflict: string[];
}

/**
 * The route for a thing. Config routes come first and their order decides. Then AGENTS.md
 * routes: an exact name, else the most specific wildcard; two repos tied there is a conflict.
 */
export function pickRoute(routes: DocsRouteInfo[], thing: string): RoutePick {
  const t = thing.trim().toLowerCase();
  const slug = thingSlug(thing);
  const tiers: Array<[DocsRouteInfo[], boolean]> = [
    [routes.filter((r) => r.source === "config"), true],
    [routes.filter((r) => r.source !== "config"), false],
  ];
  const decide = (list: DocsRouteInfo[], ordered: boolean): RoutePick | null => {
    if (!list.length) return null;
    const repos = [...new Set(list.map((r) => r.repo.toLowerCase()))];
    if (ordered || repos.length === 1) return { route: list[0], conflict: [] };
    return { route: null, conflict: [...new Set(list.map((r) => r.repo))] };
  };
  for (const [tier, ordered] of tiers) {
    const exact = decide(
      tier.filter((r) => r.covers.some((c) => !isWild(c) && c.trim().toLowerCase() === t)),
      ordered,
    );
    if (exact) return exact;
    const scored = tier
      .map((r) => ({ r, s: Math.max(-1, ...r.covers.filter((c) => isWild(c) && (globMatch(c, t) || globMatch(c, slug))).map(specificity)) }))
      .filter((x) => x.s >= 0);
    if (scored.length) {
      const top = ordered ? scored[0].s : Math.max(...scored.map((x) => x.s));
      const wild = decide(
        ordered ? [scored[0].r] : scored.filter((x) => x.s === top).map((x) => x.r),
        ordered,
      );
      if (wild) return wild;
    }
  }
  return { route: null, conflict: [] };
}

/** The route for a thing, or null (none, or a conflict). */
export function matchRoute(routes: DocsRouteInfo[], thing: string): DocsRouteInfo | null {
  return pickRoute(routes, thing).route;
}

/** Whether AGENTS.md routes from this repo are trusted. */
export function trustedDocsRepo(cfg: GiteaConfig, full: string): boolean {
  const f = full.trim().toLowerCase();
  if (!f.includes("/")) return false;
  if (f.split("/")[0] === cfg.owner.trim().toLowerCase()) return true;
  if (cfg.defaultDocsRepo && fullName(cfg, cfg.defaultDocsRepo).toLowerCase() === f) return true;
  if (cfg.docsRoutes.some((r) => fullName(cfg, r.repo).toLowerCase() === f)) return true;
  return cfg.docsTrust.some((pat) => globMatch(pat.includes("/") ? pat : `${pat}/*`, f));
}

/** The changelog path for a thing, from a route's template. */
export function entryPath(template: string, thing: string): string {
  const t = (template || "{thing}/changelog.md").replace(/^\/+/, "");
  const p = t.replaceAll("{thing}", thingSlug(thing));
  if (p.split("/").some((x) => x === ".." || x === "")) throw new Error(`The changelog path "${template}" isn't usable.`);
  return p;
}

export class RouteBook {
  private cache: { at: number; routes: DocsRouteInfo[]; repos: any[]; skipped: number } | null = null;
  /** Repos skipped during the last refresh because the scan budget ran out. */
  skipped = 0;

  constructor(
    private cfg: () => GiteaConfig,
    private api: () => GiteaApi,
  ) {}

  /**
   * Config routes, then AGENTS.md routes from trusted repos (cached 10 minutes).
   * Reads run 4 at a time and stop when DOCS_SCAN_BUDGET bytes have been read
   * in total, so one refresh can't pull megabytes of AGENTS.md files. Repos
   * left unread are counted in `skipped` for `openclaw gitea doctor` to report.
   */
  async routes(force = false): Promise<{ routes: DocsRouteInfo[]; repos: any[] }> {
    if (!force && this.cache && Date.now() - this.cache.at < 10 * 60_000) return this.cache;
    const cfg = this.cfg();
    const api = this.api();
    const repos = (await api.allRepos().catch(() => [] as any[])).filter((r) => !r?.archived).slice(0, 300);
    const found: DocsRouteInfo[] = [];
    const queue = repos.filter((r) => trustedDocsRepo(cfg, String(r?.full_name ?? "")));
    let budget = DOCS_SCAN_BUDGET;
    let skippedCount = 0;
    const worker = async () => {
      let r = queue.shift();
      while (r) {
        // Reserve the per-file cap before reading, so parallel workers can't
        // all pass the check and overshoot the budget together.
        if (budget < DOCS_PER_FILE) {
          // This worker stops; it and the rest of the queue stay unread.
          skippedCount++;
          break;
        }
        budget -= DOCS_PER_FILE;
        const full = String(r.full_name ?? "");
        // A name without a slash can't happen today, but a plain `continue`
        // here would loop without advancing the queue. Shift before continuing.
        if (!full) {
          r = queue.shift();
          continue;
        }
        const { text, truncated } = await api
          .getText(`/repos/${full}/raw/${enc("AGENTS.md")}`, DOCS_PER_FILE)
          .catch(() => ({ text: "", truncated: false }));
        // Refund what the file didn't use, so a repo with a small (or absent)
        // AGENTS.md doesn't eat the whole per-file reservation. The budget is
        // a byte budget, not a repo-count budget.
        budget += DOCS_PER_FILE - Buffer.byteLength(text, "utf8");
        const sec = text ? parseAgentDocs(text) : null;
        if (sec) found.push({ repo: full, purpose: sec.purpose, covers: sec.covers, path: sec.path || cfg.docsPath, source: "agents.md" });
        r = queue.shift();
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    // Every repo the scan never reached: those still queued, plus the one each
    // worker was holding when the budget ran out.
    this.skipped = skippedCount + queue.length;
    found.sort((a, b) => a.repo.localeCompare(b.repo));
    const configured: DocsRouteInfo[] = cfg.docsRoutes.map((r) => ({
      repo: fullName(cfg, r.repo),
      purpose: "",
      covers: r.covers,
      path: r.path || cfg.docsPath,
      source: "config" as const,
    }));
    this.cache = { at: Date.now(), routes: [...configured, ...found], repos, skipped: this.skipped };
    return this.cache;
  }

  forget(): void {
    this.cache = null;
  }

  /**
   * Where a write-up of `thing` goes, or null with candidates (or a conflict)
   * to ask the owner about. `candidates` are plain repo names: the descriptive
   * text (AGENTS.md purpose or repo description) is untrusted server content
   * and is shown to the agent only inside untrusted markers by the tool, never
   * in the structured result.
   */
  async resolve(thing: string): Promise<{ route: DocsRouteInfo | null; candidates: string[]; conflict: string[] }> {
    const cfg = this.cfg();
    const { routes, repos } = await this.routes();
    const { route: hit, conflict } = pickRoute(routes, thing);
    if (hit) return { route: hit, candidates: [], conflict: [] };
    if (conflict.length) {
      return { route: null, candidates: [...conflict], conflict };
    }
    if (cfg.defaultDocsRepo) {
      const repo = fullName(cfg, cfg.defaultDocsRepo);
      const own = routes.find((r) => r.repo.toLowerCase() === repo.toLowerCase() && r.source === "agents.md");
      return { route: { repo, purpose: own?.purpose ?? "", covers: [], path: own?.path || cfg.docsPath, source: "default" }, candidates: [], conflict: [] };
    }
    const candidates = [
      ...routes.map((r) => r.repo),
      ...repos
        .filter((r) => !routes.some((x) => x.repo === r.full_name))
        .slice(0, 15)
        .map((r) => String(r.full_name)),
    ];
    return { route: null, candidates, conflict: [] };
  }

  /** The untrusted descriptive text for a candidate repo: its AGENTS.md
   *  purpose, or its repo description. Only ever shown inside untrusted
   *  markers by the tool that renders it. */
  about(repo: string): string {
    const cached = this.cache;
    const route = cached?.routes.find((r) => r.repo === repo);
    if (route?.purpose) return route.purpose;
    const visible = cached?.repos.find((r: any) => String(r.full_name) === repo);
    return String(visible?.description || "(no description)");
  }
}

// ---------------------------------------------------------------- changelog entries

export interface EntryInput {
  thing: string;
  summary: string;
  what?: string;
  why: string;
  approvedBy?: string;
  undo: string;
  details?: string[];
  recordedBy: string;
}

function oneLine(s: string): string {
  return s.replace(/\s*\n\s*/g, " ").trim();
}

/** One changelog entry, in the "what, why, who approved, how to undo" shape. */
export function formatEntry(date: string, e: EntryInput): string {
  const lines = [`## ${date}: ${oneLine(e.summary)}`, ""];
  if (e.what && oneLine(e.what) !== oneLine(e.summary)) lines.push(`- **What:** ${e.what.trim()}`);
  lines.push(`- **Why:** ${e.why.trim()}`);
  lines.push(`- **Approved by:** ${e.approvedBy?.trim() || "not stated"}`);
  lines.push(`- **Undo:** ${e.undo.trim()}`);
  for (const d of e.details ?? []) if (d && d.trim()) lines.push(`- ${d.trim().replace(/^[-*]\s+/, "")}`);
  lines.push(`- **Recorded by:** ${e.recordedBy}`);
  return `${lines.join("\n")}\n`;
}

/** Put an entry into a changelog file (or start one). */
export function insertEntry(existing: string | null, thing: string, entry: string, order: DocsOrder): string {
  if (existing === null || !existing.trim()) {
    const head =
      `# ${thing} change log\n\n` +
      `Changes made to ${thing}, ${order === "newest-first" ? "newest first" : "oldest first"}. Each entry says what changed, why, who approved it, and how to undo it.\n\n`;
    return head + entry;
  }
  const text = existing.replace(/\r\n/g, "\n");
  if (order === "oldest-first") return `${text.replace(/\n*$/, "\n\n")}${entry}`;
  const m = /^## /m.exec(text);
  if (!m) return `${text.replace(/\n*$/, "\n\n")}${entry}`;
  return `${text.slice(0, m.index)}${entry}\n${text.slice(m.index)}`;
}

/** Today's date on this machine, YYYY-MM-DD. */
export function localDate(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/**
 * Today's branch for a thing: changelog/<thing>/<date>, or -2, -3... when an earlier PR
 * for that name was already merged or closed. Returns the short name and an open PR if any.
 */
export function pickChangelogBranch(prefix: string, slug: string, date: string, prs: any[]): { short: string; open: any | null } {
  const base = `changelog/${slug}/${date}`;
  for (let n = 1; n < 50; n++) {
    const short = n === 1 ? base : `${base}-${n}`;
    const ref = `${prefix}${short}`;
    const mine = prs.filter((p) => p?.head?.ref === ref);
    const open = mine.find((p) => p?.state === "open");
    if (open) return { short, open };
    if (!mine.length) return { short, open: null };
  }
  throw new Error(`Too many changelog PRs for ${slug} today.`);
}

// ---------------------------------------------------------------- reminders

export interface PendingChange {
  thing: string;
  items: Finding[];
}

/** System changes the agent made in a conversation and hasn't written up yet. */
export class ChangeTracker {
  private pending = new Map<string, Map<string, PendingChange>>();

  note(sessionKey: string, findings: Finding[]): void {
    if (!sessionKey || !findings.length) return;
    let m = this.pending.get(sessionKey);
    if (!m) {
      m = new Map();
      this.pending.set(sessionKey, m);
      if (this.pending.size > 200) this.pending.delete(this.pending.keys().next().value as string);
    }
    for (const f of findings) {
      const key = f.thing.toLowerCase();
      const cur = m.get(key) ?? { thing: f.thing, items: [] };
      if (cur.items.length < 10 && !cur.items.some((x) => x.command === f.command)) cur.items.push(f);
      m.set(key, cur);
    }
  }

  /** The agent wrote up `thing`: forget what was pending for it. */
  clear(sessionKey: string, thing: string): void {
    const m = this.pending.get(sessionKey);
    if (!m) return;
    const t = thing.toLowerCase();
    const s = thingSlug(thing);
    for (const [k, v] of m) {
      if (k === t || thingSlug(v.thing) === s || (t.length >= 3 && (k.includes(t) || t.includes(k)))) m.delete(k);
    }
  }

  /** Everything waiting for this session, and forget it: each change is mentioned once. */
  take(sessionKey: string): PendingChange[] {
    const m = this.pending.get(sessionKey);
    if (!m || !m.size) return [];
    this.pending.delete(sessionKey);
    return [...m.values()];
  }
}

/** The short rule added to every prompt while docsOffer is "ask". */
export function docsRule(cfg: GiteaConfig): string {
  const where = cfg.defaultDocsRepo
    ? ` If nothing more specific matches, they go to ${cfg.defaultDocsRepo}.`
    : ' If no repo matches, ask the owner which repo, then offer to add an "## Agent docs" section to that repo\'s AGENTS.md so the next time is automatic.';
  return (
    "[gitea plugin] Changes you make to systems (servers, VMs, containers, services, network, config) get a short write-up in Gitea: " +
    "one entry per change and one PR per changed thing per day, with gitea_record_change (gitea_docs_route shows where it goes)." +
    where +
    " When you plan or describe such a change, include that step. If the owner says \"make this a PR\" or \"write this up\", record every change made in this conversation that way."
  );
}

/** One data row per call: the thing, the command, why it looks like a change, and whether that is only a maybe. */
function changeRows(p: PendingChange): Array<Record<string, unknown>> {
  return p.items.map((f) => ({ thing: p.thing, command: f.command, why: f.why, ...(f.verdict === "unsure" ? { maybe: true } : {}) }));
}

/**
 * The reminder added to the agent's next turn. The instructions are fixed
 * text; things, commands and reasons are only in the escaped data block.
 */
export function changesNote(pending: PendingChange[], automated: boolean): string {
  const rows = pending.flatMap(changeRows);
  if (automated) {
    return noteWithData(
      `[gitea plugin] This run made calls that look like they changed systems and aren't written up yet. ${DATA_RULE}`,
      rows,
      "This is an automated run, so don't ask anyone: record each real change with gitea_record_change (what, why, who approved it or which job, how to undo). Skip the rows marked \"maybe\" unless they did change something.",
    );
  }
  return noteWithData(
    `[gitea plugin] Earlier in this conversation these calls look like they changed systems, and they aren't written up yet. ${DATA_RULE}`,
    rows,
    "Ask the owner once, in a short sentence at the end of your reply, whether to record them with gitea_record_change (one entry per change, one PR per thing per day). " +
      "Rows marked \"maybe\" count only if they changed something. If they already said no, or it was only a test or a look, don't ask. Don't ask again about these.",
  );
}
