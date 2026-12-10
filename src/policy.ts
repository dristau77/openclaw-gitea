import { type CreateOp, OP_CAP, opsToday } from "./actionlog.js";
import type { GiteaApi } from "./api.js";
import { type GiteaConfig, checkoutDir, fullName, ruleFor } from "./config.js";
import { currentBranch, hasCheckout, unpushedSubjects } from "./git.js";
import { type RunInfo, UNKNOWN_RUN, isAutomated } from "./runctx.js";

export interface ApprovalRequest {
  title: string;
  description: string;
  severity: "info" | "warning" | "critical";
  allowedDecisions: Array<"allow-once" | "deny">;
  timeoutMs: number;
}

export type PolicyDecision =
  | { kind: "allow" }
  | { kind: "block"; reason: string }
  | { kind: "approve"; request: ApprovalRequest };

const ALLOW: PolicyDecision = { kind: "allow" };

/** Tools that write; automation "off" refuses all of them in automated runs. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "gitea_checkout",
  "gitea_write_file",
  "gitea_copy_in",
  "gitea_remove_file",
  "gitea_move_file",
  "gitea_commit",
  "gitea_sync_branch",
  "gitea_push",
  "gitea_open_pr",
  "gitea_update_pr",
  "gitea_comment",
  "gitea_open_issue",
  "gitea_create_repo",
  "gitea_record_change",
]);

/**
 * Tools that always create something, for an early refusal before the call.
 * This is only a fast path: the budget is enforced where the creation
 * happens (reserveOp in tools.ts), for every tool that can create, including
 * gitea_record_change, which opens a PR only when the day's PR isn't open yet.
 */
const ALWAYS_CREATES: Record<string, CreateOp> = {
  gitea_open_pr: "pr_created",
  gitea_open_issue: "issue_created",
  gitea_comment: "comment_created",
};

const NOBODY = "This is an automated run (nobody is there to approve it)";

/**
 * Decide, before a gitea_* tool runs, whether it needs the owner's approval or is refused.
 * The tools enforce their own hard refusals; this adds approvals and the rules for
 * automated runs (cron, heartbeat), where no one can answer an approval request.
 */
export async function decide(
  toolName: string,
  params: Record<string, any>,
  cfg: GiteaConfig,
  api: GiteaApi,
  run: RunInfo = UNKNOWN_RUN,
): Promise<PolicyDecision> {
  const auto = isAutomated(run);
  if (auto && WRITE_TOOLS.has(toolName)) {
    if (cfg.automation === "off") {
      return { kind: "block", reason: `${NOBODY}, and the gitea plugin's setup doesn't let automated runs change Gitea. Report the change instead.` };
    }
    const op = ALWAYS_CREATES[toolName];
    if (op) {
      const capName = OP_CAP[op];
      const limit = cfg.dailyCaps[capName];
      const used = opsToday(cfg, run, op);
      if (!Number.isFinite(used)) {
        return { kind: "block", reason: "Couldn't read today's daily-limit record, so nothing can be created in this automated run. Report it to the owner." };
      }
      if (used >= limit) {
        return {
          kind: "block",
          reason: `Daily limit reached: automated runs of agent ${run.agentId || "(unknown)"} may create ${limit} ${capName} a day, from any gitea tool, and ${used} were made today. Report it instead; the owner can raise dailyCaps.${capName} in setup.`,
        };
      }
    }
  }
  const approve = (request: Omit<ApprovalRequest, "timeoutMs" | "allowedDecisions">): PolicyDecision => ({
    kind: "approve",
    request: { ...request, allowedDecisions: ["allow-once", "deny"], timeoutMs: cfg.approvalTimeoutMs },
  });

  switch (toolName) {
    case "gitea_create_repo": {
      if (auto) return { kind: "block", reason: `${NOBODY}: automated runs can't create repos. Report what is needed instead.` };
      const vis = params.private === false ? "PUBLIC" : "private";
      return approve({
        title: `Create Gitea repo ${cfg.owner}/${params.name}`,
        description: `The agent wants to create a new ${vis} repo ${cfg.owner}/${params.name} on ${cfg.baseUrl}.`,
        severity: params.private === false ? "critical" : "warning",
      });
    }
    case "gitea_push": {
      const full = fullName(cfg, String(params.repo ?? ""));
      if (!hasCheckout(cfg, full)) return ALLOW; // the tool reports the error
      const dir = checkoutDir(cfg, full);
      const branch = await currentBranch(cfg, dir);
      const base = (await api.repo(full)).default_branch;
      if (branch !== base) return ALLOW;
      if (ruleFor(cfg, full) !== "direct-push") {
        return { kind: "block", reason: `${full} is pr-only; ${base} only changes through a merged PR.` };
      }
      if (auto) {
        return { kind: "block", reason: `${NOBODY}: automated runs never push to ${base}. Push a work branch and open a PR instead.` };
      }
      const subjects = await unpushedSubjects(cfg, dir, 10).catch(() => [] as string[]);
      const list = subjects.length
        ? `\n\nCommits (${subjects.length === 10 ? "newest 10" : subjects.length}):\n${subjects.map((s) => `- ${s}`).join("\n")}`
        : "";
      return approve({
        title: `Push straight to ${full} ${base}`,
        description: `The agent wants to push commits directly to ${base} of ${full}, without a pull request.${list}`,
        severity: "warning",
      });
    }
    case "gitea_update_pr": {
      if (!params.close) return ALLOW;
      // Branch names are chosen by callers, so a branchPrefix never proves the
      // agent opened the PR: every close asks the owner, and automated runs -
      // which can't get an answer - are refused outright.
      if (auto) return { kind: "block", reason: `${NOBODY}: automated runs can't close PRs; report it to the owner instead.` };
      const full = fullName(cfg, String(params.repo ?? ""));
      const pr = await api.get(`/repos/${full}/pulls/${Number(params.number)}`);
      return approve({
        title: `Close PR #${params.number} in ${full}`,
        description: `The agent wants to close "${String(pr?.title ?? "").slice(0, 200)}" (branch ${pr?.head?.ref}).`,
        severity: "warning",
      });
    }
    default:
      return ALLOW;
  }
}
