import { executeTradePlan } from "./shared/tradeRequest";
import type { AgentApi, AgentTradeRequest } from "./agentApi";
import {
  type AskedRequest,
  checkAgentRequest,
  UnsafePlanError,
} from "./agentSafety";
import { DIRECT_READS_MIN_CHECK_MS } from "./agentRelayTransport";
import { messageOf, sleep as defaultSleep } from "./util";

type Info = Parameters<typeof checkAgentRequest>[0]["info"];
type Exchange = Parameters<typeof executeTradePlan>[1];

export const DEFAULT_TRADE_BUDGET_MS = 30_000;
export const PRE_SIGN_BUDGET_MS = 12_000;
export const OUTCOME_WAIT_MS = 12_000;
const OUTCOME_POLL_MS = 1_500;
const MIN_SEND_BUDGET_MS = 3_000;
const REPORT_RESERVE_MS = 4_000;
const FINAL_READ_RESERVE_MS = 2_000;

/** The request approves the key itself: only the user signs that, at its confirm_url */
export class KeyApprovalRequest extends Error {}

export type ExecutedTradeRequest = {
  request: AgentTradeRequest;
  /** why your MCP signed nothing; the request is reported never sent */
  refused?: string;
  /** a step after the request's own action that didn't go through (TP/SL, replaced legs) */
  followUpProblem?: string;
};

const runWithinBudget = async <T>(
  budgetMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `timed out after ${Math.ceil(budgetMs / 1000)}s before signing`,
      );
      controller.abort(error);
      reject(error);
    }, budgetMs);
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * What to say of the legs a market entry's plan sets once it filled, when the
 * run stopped at the entry and the entry went through anyway (a repeated send
 * refused for a reason that says nothing of the first)
 */
const unsentLegsProblem = (
  plan: AgentTradeRequest["plan"],
  { status, result }: AgentTradeRequest,
): string | undefined => {
  if (status !== "EXECUTED" && status !== "CLAIMED" && status !== "UNKNOWN") {
    return undefined;
  }
  const unsent = (plan?.steps ?? []).filter(
    (step) => step.role === "follow_up" && step.method === "order",
  );
  if (unsent.length === 0) return undefined;
  const missing = `didn't ${unsent.map((step) => step.purpose).join(" or ")}: your Dreamcash MCP never sent that step.`;
  const isOpen =
    (result?.executedSize ?? 0) > 0
      ? "The order went through, so the position is open without it"
      : "If the order fills, the position is open without it";
  return `${missing} ${isOpen}: set it with request_set_tp_sl, or tell the user.`;
};

/**
 * Carries out the trade request the agent's own call made, with its key:
 * claims it (the API builds the plan from prices now, within the user's
 * limits, and lets one claim through), checks the request and plan are what
 * the call asked for within a strict pre-sign budget, signs locally and sends
 * once, then waits for the outcome Hyperliquid shows.
 */
export const executeTradeRequest = async ({
  id,
  asked,
  agentAddress,
  api,
  info,
  relayInfo = info,
  exchange,
  budgetMs = DEFAULT_TRADE_BUDGET_MS,
  preSignBudgetMs = PRE_SIGN_BUDGET_MS,
  outcomeWaitMs = OUTCOME_WAIT_MS,
  now = Date.now,
  sleep = defaultSleep,
}: {
  id: string;
  asked: AskedRequest;
  agentAddress: `0x${string}`;
  api: AgentApi;
  info: Info;
  /** reads through the API alone, for a check too short to try Hyperliquid first */
  relayInfo?: Info;
  exchange: Exchange;
  budgetMs?: number;
  preSignBudgetMs?: number;
  outcomeWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<ExecutedTradeRequest> => {
  const totalDeadline = now() + budgetMs;
  const request = await api.get(id);
  if (request.status !== "PENDING") return { request };
  if (request.kind === "APPROVE_AGENT") throw new KeyApprovalRequest();
  const claimed = await api.claim(id);

  const reportUnsent = async (
    refused: string,
  ): Promise<ExecutedTradeRequest> => {
    await api.notSent(id, refused).catch(() => undefined);
    return { request: await api.get(id).catch(() => claimed), refused };
  };

  const checkBudgetMs = Math.min(
    preSignBudgetMs,
    totalDeadline - now() - MIN_SEND_BUDGET_MS - REPORT_RESERVE_MS,
  );
  if (checkBudgetMs <= 0) {
    return reportUnsent("your Dreamcash MCP ran out of time before signing");
  }

  const refused = await runWithinBudget(checkBudgetMs, (signal) =>
    checkAgentRequest({
      claimed,
      asked,
      agentAddress,
      info: checkBudgetMs < DIRECT_READS_MIN_CHECK_MS ? relayInfo : info,
      signal,
    }),
  ).then(
    () => undefined,
    (error: unknown) =>
      error instanceof UnsafePlanError
        ? `refused by your Dreamcash MCP: ${error.message}`
        : `your Dreamcash MCP couldn't check it against Hyperliquid: ${messageOf(error)}`,
  );
  if (refused) {
    // nothing was signed
    return reportUnsent(refused);
  }

  if (totalDeadline - now() < MIN_SEND_BUDGET_MS) {
    // nothing was signed
    return reportUnsent("your Dreamcash MCP ran out of time before signing");
  }

  // from here something may reach Hyperliquid: only its own refusal says
  // otherwise, so an unexpected error is an unknown outcome
  const execution = await executeTradePlan(claimed.plan, exchange, {
    expiresAfter: claimed.expiresAfter,
  }).catch((error: unknown) => ({
    kind: "sent" as const,
    accepted: false,
    followUpProblem: `outcome unknown: ${messageOf(error)}`,
  }));
  let followUpProblem: string | undefined;
  if (execution.kind === "notSent") {
    // unreported, the API fails it on its own once the signed deadline passed
    await api.notSent(id, execution.reason).catch(() => undefined);
  } else {
    followUpProblem = execution.followUpProblem;
    // settles an action with nothing to read back (a margin change)
    if (execution.accepted) await api.sent(id).catch(() => undefined);
  }

  // Read once right away (a relayed refusal, margin change or immediate fill is
  // already settled), then poll while claimed within the remaining tool budget.
  const outcomeDeadline = Math.min(
    now() + outcomeWaitMs,
    totalDeadline - FINAL_READ_RESERVE_MS,
  );
  let current: AgentTradeRequest = await api.get(id).catch(() => claimed);
  while (current.status === "CLAIMED" && now() < outcomeDeadline) {
    const remaining = outcomeDeadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(OUTCOME_POLL_MS, remaining));
    const read = await api.get(id).catch(() => undefined);
    if (!read) break;
    current = read;
  }
  return {
    request: current,
    followUpProblem:
      execution.kind === "notSent"
        ? unsentLegsProblem(claimed.plan, current)
        : followUpProblem,
  };
};
