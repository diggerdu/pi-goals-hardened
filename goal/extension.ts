import { getSupportedThinkingLevels, isContextOverflow } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { auditGoal, type AuditAttempt } from "./audit.ts";

const ENTRY = "maintain-goal-v1";
const TOOL = "submit_goal";
const SUBMIT_INSTRUCTION = `Call ${TOOL} when the goal is verified or genuinely blocked. Include concrete evidence; if blocked, explain what you tried, what is missing, and what would unlock the work. Do not claim completion while blocked.`;
const MAX_REVIEWS = 3;
const REVIEW_HISTORY_LIMIT = 6;
const MINUTE = 60_000;
const MAX_RETRY_DELAY = 128 * MINUTE;
const RETRY_BUDGET = 12 * 60 * MINUTE;
// shortcut: providers expose inconsistent error text; extend with observed quota/auth codes as needed.
const ACCOUNT_ERROR = /insufficient_quota|usage[\s_-]+limit|quota[\s_-]+(?:exceeded|exhausted)|out of budget|insufficient.balance|billing|GoUsageLimitError|FreeUsageLimitError|"code"\s*:\s*"?1308\b|\b(?:401|403|402|unauthorized|invalid_api_key)\b/i;
const NO_KEY = /no (?:api key|credentials) for|missing (?:api key|credentials)/i;

type Goal = {
  objective: string;
  status: "active" | "paused" | "complete";
  needsCheck: boolean;
  reviewHistory?: AuditAttempt[];
};

const modelId = (model: NonNullable<ExtensionContext["model"]>) => `${model.provider}/${model.id}`;

function readReviewHistory(value: unknown): AuditAttempt[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-REVIEW_HISTORY_LIMIT).flatMap(attempt => {
    if (!attempt || typeof attempt.claim !== "string" || typeof attempt.reason !== "string" ||
      (attempt.verdict !== "approve" && attempt.verdict !== "reject" && attempt.verdict !== "blocked" && attempt.verdict !== "error")) return [];
    return [{
      claim: attempt.claim.slice(0, 4000), verdict: attempt.verdict, reason: attempt.reason.slice(0, 2000),
      ...(typeof attempt.reviewerReason === "string" ? { reviewerReason: attempt.reviewerReason.slice(0, 2000) } : {}),
    }];
  });
}

function recordReview(goal: Goal, attempt: AuditAttempt): Goal {
  // shortcut: keep the latest six attempts in each snapshot; use a separate ledger if longer histories are needed.
  return { ...goal, reviewHistory: [...(goal.reviewHistory ?? []), attempt].slice(-REVIEW_HISTORY_LIMIT) };
}

export default function goalExtension(pi: ExtensionAPI) {
  let goal: Goal | null = null;
  let command: string | undefined;
  let claim: string | undefined;
  let lastStatement: string | undefined;
  let review: AbortController | undefined;
  let backoff: ReturnType<typeof setTimeout> | undefined;
  let fallback: {
    model: NonNullable<ExtensionContext["model"]>;
    thinking: Parameters<ExtensionAPI["setThinkingLevel"]>[0];
    timeout: number;
  } | undefined;
  let failureSince: number | undefined;
  let failure: "account" | "retry" | undefined;
  let retries = 0;
  let waitedMs = 0;
  let reviews = 0;

  function clearBackoff() {
    clearTimeout(backoff);
    backoff = undefined;
  }

  function reset() {
    review?.abort();
    clearBackoff();
    claim = lastStatement = failure = failureSince = undefined;
    reviews = retries = waitedMs = 0;
  }

  function save(next: Goal | null, ctx: ExtensionContext) {
    pi.appendEntry(ENTRY, next);
    goal = next;
    ctx.ui.setStatus(ENTRY, next ? `goal: ${next.status}` : undefined);
  }

  function pause(ctx: ExtensionContext, reason?: string) {
    reset();
    if (goal?.status === "active") save({ ...goal, status: "paused" }, ctx);
    if (reason) ctx.ui.notify(reason, "warning");
  }

  function start(next: Goal, ctx: ExtensionContext) {
    reset();
    save(next, ctx);
    pi.sendMessage({ customType: ENTRY, content: `Active goal:\n${next.objective}\n${SUBMIT_INSTRUCTION}`, display: true }, { triggerTurn: true });
  }

  function restore(ctx: ExtensionContext) {
    reset();
    command = fallback = undefined;
    const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === ENTRY);
    const data = entry?.type === "custom" ? entry.data as Partial<Goal> | null : null;
    goal = data && typeof data.objective === "string" && typeof data.needsCheck === "boolean" &&
      (data.status === "active" || data.status === "paused" || data.status === "complete")
      ? {
        objective: data.objective, needsCheck: data.needsCheck, status: data.status === "complete" ? "complete" : "paused",
        reviewHistory: readReviewHistory(data.reviewHistory),
      } : null;
    ctx.ui.setStatus(ENTRY, goal ? `goal: ${goal.status}` : undefined);
  }

  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", () => reset());

  pi.registerCommand("goal-check", {
    description: "Authorize a shell command for the next goal's independent review",
    async handler(args, ctx) {
      if (!ctx.isIdle() || goal?.status === "active" || !args.trim()) {
        ctx.ui.notify("Use /goal-check <trusted command> while the goal is idle or paused.", "warning");
        return;
      }
      command = args.trim();
      ctx.ui.notify("Verifier authorized for the next start or resume. It runs locally with your permissions.", "info");
    },
  });

  pi.registerCommand("goal-fallback", {
    description: "Show Goal fallback status, or use /goal-fallback on|off",
    async handler(args, ctx) {
      const text = args.trim();
      if (!text) {
        const state = fallback
          ? `Goal fallback: ${modelId(fallback.model)}, thinking ${fallback.thinking}, timeout ${fallback.timeout / MINUTE}m${ctx.model && modelId(ctx.model) === modelId(fallback.model) ? " (already selected)" : ""}.`
          : "Goal fallback is off.";
        return ctx.ui.notify(state, "info");
      }
      if (text !== "on" && text !== "off") return ctx.ui.notify("Use /goal-fallback [on|off].", "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("Change Goal fallback while Pi is idle.", "warning");
      if (text === "off") {
        fallback = undefined;
        if (failure === "account" && backoff !== undefined) {
          pause(ctx, "Goal paused after an account error. Use /goal resume when ready.");
        }
        return ctx.ui.notify("Goal fallback disabled.", "info");
      }
      if (!ctx.hasUI) return ctx.ui.notify("Goal fallback setup requires interactive UI.", "warning");
      if (backoff !== undefined) return ctx.ui.notify("Pause the goal before changing its backup model during backoff.", "warning");
      const available = ctx.scopedModels.length ? ctx.scopedModels.map(entry => entry.model) : ctx.modelRegistry.getAvailable();
      const models = available.filter(model => !ctx.model || modelId(model) !== modelId(ctx.model));
      if (!models.length) return ctx.ui.notify("No other available model to use as a backup.", "warning");
      const selected = await ctx.ui.select("Goal backup model (can receive this session's context)", models.map(modelId));
      const model = models.find(candidate => modelId(candidate) === selected);
      if (!model) return;
      const levels = getSupportedThinkingLevels(model);
      const choice = await ctx.ui.select("Backup thinking level", levels);
      const thinking = levels.find(level => level === choice);
      if (!thinking) return;
      const input = await ctx.ui.input("Switch after consecutive API failures (minutes, 1-720)", "15");
      if (input === undefined) return;
      const minutes = Number(input.trim() || "15");
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > RETRY_BUDGET / MINUTE) {
        return ctx.ui.notify("Enter a whole number of minutes from 1 to 720.", "warning");
      }
      if (!ctx.isIdle() || backoff !== undefined) return ctx.ui.notify("Goal fallback was not changed because Pi started work.", "warning");
      fallback = { model, thinking, timeout: minutes * MINUTE };
      ctx.ui.notify(`Goal fallback enabled: ${modelId(model)}, thinking ${thinking}, timeout ${minutes}m.`, "info");
    },
  });

  pi.registerCommand("goal", {
    description: "Set a goal, or use /goal status|pause|resume|clear",
    async handler(args, ctx) {
      const text = args.trim();
      if (!text || text === "status") {
        ctx.ui.notify(goal ? `${goal.status}: ${goal.objective}${goal.needsCheck ? " (verifier required)" : ""}` : "No goal.", "info");
      } else if (text === "pause" || text === "clear") {
        if (text === "clear") {
          const wasActive = goal?.status === "active";
          reset();
          command = undefined;
          save(null, ctx);
          if (wasActive && !ctx.isIdle()) ctx.abort();
        } else if (goal?.status === "active") {
          pause(ctx);
          if (!ctx.isIdle()) ctx.abort();
        }
      } else if (!ctx.isIdle()) {
        ctx.ui.notify("Wait for the current run or use /goal pause.", "warning");
      } else if (text === "resume") {
        if (goal?.status !== "paused" || (goal.needsCheck && !command)) {
          ctx.ui.notify("Resume requires a paused goal and, if previously required, /goal-check <trusted command>.", "warning");
          return;
        }
        start({ ...goal, status: "active", needsCheck: !!command }, ctx);
      } else if (goal && goal.status !== "complete") {
        ctx.ui.notify("Clear the previous goal before starting a new one.", "warning");
      } else if (text.length > 4000) {
        ctx.ui.notify("Goal must be at most 4000 characters.", "warning");
      } else {
        start({ objective: text, status: "active", needsCheck: !!command }, ctx);
      }
    },
  });

  pi.registerTool({
    name: TOOL, label: "Submit goal for review",
    description: "Submit verified completion or a genuine blocker for independent review. Provide concrete evidence, what you tried, and what is still needed. Submission is not approval.",
    parameters: Type.Object({ summary: Type.String({ minLength: 1, maxLength: 4000 }) }),
    executionMode: "sequential",
    async execute(_id, { summary }, signal) {
      signal?.throwIfAborted();
      if (goal?.status !== "active" || claim || !summary.trim()) throw new Error("No active goal ready to submit.");
      claim = summary.trim();
      return { content: [{ type: "text", text: "Submitted for independent review after the worker settles." }], details: {}, terminate: true };
    },
  });

  const message = (content: string) => ({ type: "custom_message" as const, customType: ENTRY, content, display: true });

  pi.on("before_agent_start", (_event, ctx) => {
    if (backoff === undefined) return;
    clearBackoff();
    ctx.ui.setStatus(ENTRY, "goal: active");
  });

  pi.on("agent_start", () => { lastStatement = undefined; });

  pi.on("turn_end", (event, ctx) => {
    if (goal?.status !== "active") return;
    if (event.outcome === "error") {
      const error = event.message;
      if (error.role !== "assistant") {
        failure = undefined;
        return;
      }
      const text = error.errorMessage ?? "";
      failure = isContextOverflow(error, ctx.model?.contextWindow ?? 0) ? undefined
        : ACCOUNT_ERROR.test(text) || NO_KEY.test(text) ? "account"
        : "retry";
      return;
    }
    if (event.outcome !== "completed") return;
    if (event.message.role === "assistant") {
      lastStatement = event.message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n").trim().slice(0, 4000);
    }
    failure = failureSince = undefined;
    retries = waitedMs = 0;
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (goal?.status !== "active") return;
    const current = goal;
    if (event.outcome !== "completed") {
      if (event.outcome !== "error") return pause(ctx, "Goal paused after cancellation.");
      const resume = message(`Resume the active goal after an API failure: ${current.objective}\nContinue from existing work and tool results. Do not repeat completed actions.`);
      if (ctx.hasPendingMessages()) return;
      const now = performance.now();
      const backup = failure && fallback && (!ctx.model || modelId(fallback.model) !== modelId(ctx.model)) ? fallback : undefined;
      const remaining = backup ? Math.ceil(backup.timeout - (now - (failureSince ??= now))) : Infinity;
      if (backup && remaining <= 0) {
        const switched = await pi.setModel(backup.model).catch(() => false);
        if (goal !== current) return;
        if (switched) {
          pi.setThinkingLevel(backup.thinking);
          failureSince = undefined;
          retries = waitedMs = 0;
          ctx.ui.notify(`Goal switched to ${modelId(backup.model)} after its ${backup.timeout / MINUTE}m fallback timeout.`, "info");
          return ctx.hasPendingMessages() ? undefined : { entries: [...event.entries, resume], continue: true };
        }
        return pause(ctx, "Goal paused because the backup model could not be selected. Use /goal resume when ready.");
      }
      const wait = failure === "retry" && waitedMs < RETRY_BUDGET
        ? Math.min(2 * MINUTE * 2 ** retries, MAX_RETRY_DELAY, RETRY_BUDGET - waitedMs, remaining)
        : backup ? remaining : undefined;
      if (wait !== undefined && (ctx.mode === "tui" || ctx.mode === "rpc")) {
        const ms = wait;
        ctx.ui.setStatus(ENTRY, `goal: retry ${retries + 1} in ${Math.ceil(ms / MINUTE)}m`);
        backoff = setTimeout(function retryGoal() {
          backoff = undefined;
          if (goal !== current) return;
          if (!ctx.isIdle() || ctx.hasPendingMessages()) {
            pause(ctx, "Goal paused because Pi was busy at retry time. Use /goal resume when ready.");
            return;
          }
          retries++;
          waitedMs += ms;
          ctx.ui.setStatus(ENTRY, "goal: active");
          pi.sendMessage(resume, { triggerTurn: true });
        }, ms);
        backoff.unref();
        return;
      }
      return pause(ctx, failure === "account"
        ? "Goal paused after an account error. Restore access or switch models, then use /goal resume."
        : waitedMs >= RETRY_BUDGET
          ? "Goal paused after 12 hours of retry waits. Use /goal resume once the API is available."
          : "Goal paused after an API error. Use /goal resume once the API is available.");
    }
    if (ctx.hasPendingMessages()) return;
    const submission = claim ?? (lastStatement || "The worker stopped without a final statement.");
    claim = lastStatement = undefined;
    const controller = new AbortController();
    review = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000), ...(ctx.signal ? [ctx.signal] : [])]);
    try {
      ctx.ui.setStatus(ENTRY, "goal: reviewing");
      reviews++;
      if (current.needsCheck && !command) throw new Error("Verifier authorization is missing.");
      const result = await auditGoal(pi, ctx, current.objective, submission, current.reviewHistory ?? [], command, signal);
      if (goal !== current) return;
      signal.throwIfAborted();
      const reviewed = recordReview(current, { claim: submission, ...result });
      if (result.verdict === "approve") {
        reset();
        command = undefined;
        const done = { ...reviewed, status: "complete" as const };
        goal = done;
        ctx.ui.setStatus(ENTRY, "goal: complete");
        return { entries: [...event.entries, { type: "custom" as const, customType: ENTRY, data: done }, message(`Goal approved: ${result.reason}`)], continue: false };
      }
      if (result.verdict === "blocked" || reviews >= MAX_REVIEWS) {
        goal = reviewed;
        pause(ctx, result.verdict === "blocked" ? "Goal paused on a verified blocker. See the review before resuming." : "Goal paused at the review limit. Use /goal resume to continue.");
        return { entries: [...event.entries, message(`Goal ${result.verdict === "blocked" ? "blocked" : "rejected"}: ${result.reason}`)], continue: false };
      }
      save(reviewed, ctx);
      return { entries: [...event.entries, message(`Goal rejected: ${result.reason}\nAddress the review findings against the original goal. ${SUBMIT_INSTRUCTION}`)], continue: true };
    } catch {
      if (goal === current) {
        goal = recordReview(current, { claim: submission, verdict: "error", reason: "The review did not produce a valid verdict." });
        pause(ctx, "Goal review could not complete. Goal remains open; use /goal resume to retry.");
      }
      return { continue: false };
    } finally {
      if (review === controller) review = undefined;
    }
  });

  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted && goal?.status === "active") pause(ctx, "Goal paused after cancellation.");
  });
}
