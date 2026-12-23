import {
  ExchangeClient,
  HttpRequestError,
  InfoClient,
  type IRequestTransport,
} from "@nktkas/hyperliquid";
import type { AbstractWallet } from "@nktkas/hyperliquid/signing";
import { type AgentApi, AgentApiError, type AgentSendBody } from "./agentApi";

const isValidSignature = (
  value: unknown,
): value is AgentSendBody["signature"] =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { r?: unknown }).r === "string" &&
  typeof (value as { s?: unknown }).s === "string" &&
  ((value as { v?: unknown }).v === 27 || (value as { v?: unknown }).v === 28);

const combineSignals = (
  a?: AbortSignal,
  b?: AbortSignal,
): AbortSignal | undefined => {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
};

/**
 * Hyperliquid transport that routes every `/info` read and locally-signed
 * `/exchange` action through the Dreamcash API's agent relay endpoints.
 * Signing still happens locally inside `ExchangeClient`; the key never leaves
 * this machine.
 */
export const createAgentRelayTransport = (
  api: Pick<AgentApi, "hlInfo" | "hlSend">,
  tradeRequestId: string,
  {
    isTestnet = false,
    getSignal,
  }: { isTestnet?: boolean; getSignal?: () => AbortSignal | undefined } = {},
): IRequestTransport => {
  let nextStepIndex = 0;

  return {
    isTestnet,
    async request<T>(
      endpoint: "info" | "exchange" | "explorer",
      payload: unknown,
      signal?: AbortSignal,
    ): Promise<T> {
      const effectiveSignal = combineSignals(signal, getSignal?.());
      if (endpoint === "info") {
        try {
          return (await api.hlInfo(
            tradeRequestId,
            payload as Record<string, unknown>,
            effectiveSignal,
          )) as T;
        } catch (error) {
          throw toTransportError(error);
        }
      }
      if (endpoint === "exchange") {
        const stepIndex = nextStepIndex++;
        const raw = (payload ?? {}) as {
          action?: unknown;
          nonce?: unknown;
          signature?: unknown;
          expiresAfter?: unknown;
        };
        if (
          !raw.action ||
          typeof raw.action !== "object" ||
          typeof raw.nonce !== "number" ||
          typeof raw.expiresAfter !== "number" ||
          !isValidSignature(raw.signature)
        ) {
          throw new Error("Signed exchange payload is incomplete");
        }
        // Explicitly whitelist only the signed action fields; never forward anything else
        const body: AgentSendBody = {
          stepIndex,
          action: raw.action as Record<string, unknown>,
          nonce: raw.nonce,
          signature: {
            r: raw.signature.r,
            s: raw.signature.s,
            v: raw.signature.v,
          },
          expiresAfter: raw.expiresAfter,
        };
        try {
          return (await api.hlSend(tradeRequestId, body, effectiveSignal)) as T;
        } catch (error) {
          throw toTransportError(error);
        }
      }
      throw new Error(`Unsupported Hyperliquid endpoint: ${endpoint}`);
    },
  };
};

// Preserve HTTP status semantics so `executeTradePlan` tells pre-send refusals
// (4xx other than 408/499) apart from lost answers (5xx, 408, 499, network/timeout).
const toTransportError = (error: unknown): HttpRequestError => {
  if (error instanceof HttpRequestError) return error;
  if (error instanceof AgentApiError) {
    return new HttpRequestError({
      response: new Response(null, { status: error.status }),
      message: error.message,
    });
  }
  return new HttpRequestError(undefined, { cause: error });
};

// The pre-sign check reads Hyperliquid itself so it need not trust our API's
// answers; some hosts reach it too slowly (30-60 s), so the direct reads share
// one deadline per request and, once one fails or it passes, every later read
// of that request goes through the relay.
export const DIRECT_READS_BUDGET_MS = 2_500;

const directFirstReads = (
  direct: IRequestTransport,
  relay: IRequestTransport,
  budgetMs: number,
): IRequestTransport => {
  let deadline: AbortSignal | undefined;
  let directGaveUp = false;
  return {
    isTestnet: relay.isTestnet,
    async request<T>(
      endpoint: "info" | "exchange" | "explorer",
      payload: unknown,
      signal?: AbortSignal,
    ): Promise<T> {
      if (endpoint !== "info" || directGaveUp) {
        return relay.request<T>(endpoint, payload, signal);
      }
      deadline ??= AbortSignal.timeout(budgetMs);
      try {
        return await direct.request<T>(
          endpoint,
          payload,
          combineSignals(signal, deadline),
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        directGaveUp = true;
        return relay.request<T>(endpoint, payload, signal);
      }
    },
  };
};

/**
 * Info and Exchange clients for one claimed trade request. Exchange calls go
 * through Dreamcash's API; info reads go to `directReads` (Hyperliquid itself)
 * first when given, else through the API.
 */
export const createAgentRelayClients = (
  api: Pick<AgentApi, "hlInfo" | "hlSend">,
  tradeRequestId: string,
  {
    directReads,
    directReadsBudgetMs = DIRECT_READS_BUDGET_MS,
    ...options
  }: {
    isTestnet?: boolean;
    getSignal?: () => AbortSignal | undefined;
    directReads?: IRequestTransport;
    directReadsBudgetMs?: number;
  } = {},
) => {
  const transport = createAgentRelayTransport(api, tradeRequestId, options);
  return {
    info: new InfoClient({
      transport: directReads
        ? directFirstReads(directReads, transport, directReadsBudgetMs)
        : transport,
    }),
    exchangeSignedBy: (wallet: AbstractWallet) =>
      new ExchangeClient({ transport, wallet }),
  };
};
