/**
 * Who is calling a tool: which agent, what started the run (the owner, cron, a heartbeat)
 * and which session. OpenClaw hands this to hooks; tools only get the run's id. The hooks
 * record it here so a tool can look it up when it runs.
 */
export const UNKNOWN_RUN = { agentId: "", trigger: "user", sessionId: "", sessionKey: "" };
/** A run nobody is watching: it can't answer approval prompts or PR offers. */
export function isAutomated(run) {
    const t = (run?.trigger ?? "").toLowerCase();
    return t !== "" && t !== "user" && t !== "manual";
}
/** Words for the trigger, for footers: "a scheduled run", "a heartbeat run". */
export function triggerWords(trigger) {
    const t = (trigger || "user").toLowerCase();
    switch (t) {
        case "user":
        case "manual":
            return "a chat with its owner";
        case "cron":
            return "a scheduled run";
        case "heartbeat":
            return "a heartbeat run";
        case "event":
            return "an event run";
        default:
            return `${/^[aeiou]/.test(t) ? "an" : "a"} ${t} run`;
    }
}
function str(v) {
    return typeof v === "string" ? v : "";
}
/** Build RunInfo from a hook or tool context; fields that aren't there stay empty. */
export function runFrom(ctx) {
    return {
        agentId: str(ctx?.agentId),
        trigger: str(ctx?.trigger) || "user",
        sessionId: str(ctx?.sessionId),
        sessionKey: str(ctx?.sessionKey),
    };
}
/** Small LRU-ish map: drops the oldest entries past `max`. */
class Recent {
    max;
    m = new Map();
    constructor(max = 500) {
        this.max = max;
    }
    set(k, v) {
        this.m.delete(k);
        this.m.set(k, v);
        while (this.m.size > this.max)
            this.m.delete(this.m.keys().next().value);
    }
    get(k) {
        return this.m.get(k);
    }
}
export class RunContexts {
    byCall = new Recent();
    byRun = new Recent();
    /** Record what a hook saw. `toolCallId` and `runId` may each be missing. */
    note(ctx, toolCallId, runId) {
        const info = runFrom(ctx);
        const rid = runId || str(ctx?.runId);
        if (rid) {
            // Keep fields an earlier hook of the same run knew and this one doesn't.
            const prev = this.byRun.get(rid);
            const merged = prev ? mergeRun(prev, info, ctx) : info;
            this.byRun.set(rid, merged);
            if (toolCallId)
                this.byCall.set(toolCallId, merged);
            return merged;
        }
        if (toolCallId)
            this.byCall.set(toolCallId, info);
        return info;
    }
    /** What is known about a tool call, from the call id, the run id, then the tool's own context. */
    resolve(toolCallId, toolCtx) {
        const fromCall = toolCallId ? this.byCall.get(toolCallId) : undefined;
        if (fromCall)
            return fromCall;
        const rid = str(toolCtx?.runId);
        const fromRun = rid ? this.byRun.get(rid) : undefined;
        if (fromRun)
            return fromRun;
        return toolCtx ? runFrom(toolCtx) : UNKNOWN_RUN;
    }
}
function mergeRun(prev, next, ctx) {
    return {
        agentId: next.agentId || prev.agentId,
        trigger: str(ctx?.trigger) ? next.trigger : prev.trigger,
        sessionId: next.sessionId || prev.sessionId,
        sessionKey: next.sessionKey || prev.sessionKey,
    };
}
/** Commit trailers that say which agent made a commit and why it ran. */
export function trailers(run) {
    const out = [];
    if (run.agentId)
        out.push(`Agent-Id: ${run.agentId}`);
    out.push(`Agent-Trigger: ${run.trigger || "user"}`);
    if (run.sessionId)
        out.push(`Agent-Session: ${run.sessionId}`);
    return out;
}
/** Footer for PRs, issues and comments the plugin writes. */
export function footer(run, what) {
    const who = run.agentId ? `OpenClaw agent \`${run.agentId}\`` : "an OpenClaw agent";
    return `\n\n---\n_${what} by ${who} during ${triggerWords(run.trigger)}, through the gitea plugin._`;
}
