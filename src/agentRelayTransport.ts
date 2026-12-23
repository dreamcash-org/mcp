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
  { isTestnet = false }: { isTestnet?: boolean } = {},
): IRequestTransport => {
  let nextStepIndex = 0;

  return {
    isTestnet,
    async request<T>(
      endpoint: "info" | "exchange" | "explorer",
      payload: unknown,
      signal?: AbortSignal,
    ): Promise<T> {
      if (endpoint === "info") {
        try {
          return (await api.hlInfo(
            tradeRequestId,
            payload as Record<string, unknown>,
            signal,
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
          return (await api.hlSend(tradeRequestId, body, signal)) as T;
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
// answers. Some hosts reach it too slowly (30-60 s), so a request's direct
// reads share one deadline, and once one fails or runs late the rest of that
// request and every request for the next few minutes read through the relay.
export const DIRECT_READS_BUDGET_MS = 2_500;
export const DIRECT_READS_PAUSE_MS = 5 * 60_000;
// a check with less time left skips the direct reads, so a late one can't
// eat the time the relay needs
export const DIRECT_READS_MIN_CHECK_MS = 6_000;

/** Hyperliquid's own /info, and until when it is skipped after a slow answer; one per process */
export type DirectReads = {
  transport: IRequestTransport;
  budgetMs: number;
  pauseMs: number;
  pausedUntil: number;
};

export const directReadsFrom = (
  transport: IRequestTransport,
  {
    budgetMs = DIRECT_READS_BUDGET_MS,
    pauseMs = DIRECT_READS_PAUSE_MS,
  }: { budgetMs?: number; pauseMs?: number } = {},
): DirectReads => ({ transport, budgetMs, pauseMs, pausedUntil: 0 });

const directFirstReads = (
  direct: DirectReads,
  relay: IRequestTransport,
): IRequestTransport => {
  // a failed direct read moves this request's other direct reads to the relay at once
  const giveUp = new AbortController();
  let deadline: AbortSignal | undefined;
  return {
    isTestnet: relay.isTestnet,
    async request<T>(
      endpoint: "info" | "exchange" | "explorer",
      payload: unknown,
      signal?: AbortSignal,
    ): Promise<T> {
      if (
        endpoint !== "info" ||
        giveUp.signal.aborted ||
        Date.now() < direct.pausedUntil
      ) {
        return relay.request<T>(endpoint, payload, signal);
      }
      deadline ??= AbortSignal.any([
        giveUp.signal,
        AbortSignal.timeout(direct.budgetMs),
      ]);
      try {
        return await direct.transport.request<T>(
          endpoint,
          payload,
          combineSignals(signal, deadline),
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        direct.pausedUntil = Date.now() + direct.pauseMs;
        giveUp.abort();
        return relay.request<T>(endpoint, payload, signal);
      }
    },
  };
};

/**
 * Info and Exchange clients for one claimed trade request. Exchange calls and
 * `relayInfo` go through Dreamcash's API; `info` reads Hyperliquid itself
 * first when `directReads` is given.
 */
export const createAgentRelayClients = (
  api: Pick<AgentApi, "hlInfo" | "hlSend">,
  tradeRequestId: string,
  {
    directReads,
    ...options
  }: { isTestnet?: boolean; directReads?: DirectReads } = {},
) => {
  const transport = createAgentRelayTransport(api, tradeRequestId, options);
  const relayInfo = new InfoClient({ transport });
  return {
    info: directReads
      ? new InfoClient({ transport: directFirstReads(directReads, transport) })
      : relayInfo,
    relayInfo,
    exchangeSignedBy: (wallet: AbstractWallet) =>
      new ExchangeClient({ transport, wallet }),
  };
};
