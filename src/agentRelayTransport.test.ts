/// <reference types="bun" />
import { describe, expect, mock, test } from "bun:test";
import { HttpRequestError, type IRequestTransport } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import {
  createAgentRelayClients,
  directReadsFrom,
} from "./agentRelayTransport";

const ID = "4b7f0a52-3f1c-4a3e-9d55-0c1f3c2b9e10";
const AGENT = privateKeyToAccount(`0x${"1".repeat(64)}`);

const relayApi = () => ({
  hlInfo: mock(async (_id: string, payload: Record<string, unknown>) => ({
    from: "relay",
    type: payload.type,
  })),
  hlSend: mock(async () => ({
    status: "ok",
    response: { type: "default" },
  })),
});

const directReads = (
  answer: (payload: { type: string }, signal?: AbortSignal) => Promise<unknown>,
  options?: Parameters<typeof directReadsFrom>[1],
) => {
  const types: string[] = [];
  const transport: IRequestTransport = {
    isTestnet: false,
    request: async <T>(
      _endpoint: string,
      payload: unknown,
      signal?: AbortSignal,
    ) => {
      types.push((payload as { type: string }).type);
      return (await answer(payload as { type: string }, signal)) as T;
    },
  };
  return { reads: directReadsFrom(transport, options), types };
};

const hangsUntilAborted = (_payload: unknown, signal?: AbortSignal) =>
  new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  });

describe("the pre-sign check's Hyperliquid reads", () => {
  test("read Hyperliquid directly and never ask the API when it answers", async () => {
    const api = relayApi();
    const direct = directReads(async ({ type }) => ({ from: "direct", type }));
    const { info } = createAgentRelayClients(api, ID, {
      directReads: direct.reads,
    });

    expect<unknown>(await info.allMids()).toEqual({
      from: "direct",
      type: "allMids",
    });
    expect<unknown>(await info.meta()).toEqual({
      from: "direct",
      type: "meta",
    });
    expect(direct.types).toEqual(["allMids", "meta"]);
    expect(api.hlInfo).not.toHaveBeenCalled();
  });

  test("go through the API once a direct read fails, and never try Hyperliquid again in that request", async () => {
    const api = relayApi();
    const direct = directReads(async () => {
      throw new HttpRequestError();
    });
    const { info } = createAgentRelayClients(api, ID, {
      directReads: direct.reads,
    });

    expect<unknown>(await info.allMids()).toEqual({
      from: "relay",
      type: "allMids",
    });
    expect<unknown>(await info.meta()).toEqual({ from: "relay", type: "meta" });
    expect(direct.types).toEqual(["allMids"]);
    expect(api.hlInfo).toHaveBeenCalledTimes(2);
  });

  test("share one deadline for the whole check: a slow direct read falls back to the API when it passes", async () => {
    const api = relayApi();
    const direct = directReads(hangsUntilAborted, { budgetMs: 20 });
    const { info } = createAgentRelayClients(api, ID, {
      directReads: direct.reads,
    });

    const startedAt = Date.now();
    const [mids, meta] = await Promise.all([info.allMids(), info.meta()]);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect<unknown>(mids).toEqual({ from: "relay", type: "allMids" });
    expect<unknown>(meta).toEqual({ from: "relay", type: "meta" });
    expect<unknown>(await info.spotMeta()).toEqual({
      from: "relay",
      type: "spotMeta",
    });
    expect(direct.types).toEqual(["allMids", "meta"]);
  });

  test("stop, without asking the API, when the check itself is aborted", async () => {
    const api = relayApi();
    const direct = directReads(hangsUntilAborted);
    const { info } = createAgentRelayClients(api, ID, {
      directReads: direct.reads,
    });
    const controller = new AbortController();

    const read = info.allMids(controller.signal);
    controller.abort(new Error("out of time"));
    await expect(read).rejects.toThrow();
    expect(api.hlInfo).not.toHaveBeenCalled();
  });

  test("leave sending to the API", async () => {
    const api = relayApi();
    const direct = directReads(async ({ type }) => ({ from: "direct", type }));
    const { exchangeSignedBy } = createAgentRelayClients(api, ID, {
      directReads: direct.reads,
    });

    await exchangeSignedBy(AGENT).cancel(
      { cancels: [{ a: 0, o: 1 }] },
      { expiresAfter: Date.now() + 60_000 },
    );
    expect(api.hlSend).toHaveBeenCalledTimes(1);
    expect(direct.types).toEqual([]);
  });

  test("after a failed direct read, later requests read through the API until the pause ends, then try Hyperliquid again", async () => {
    let failing = true;
    const direct = directReads(
      async ({ type }) => {
        if (failing) throw new HttpRequestError();
        return { from: "direct", type };
      },
      { pauseMs: 60_000 },
    );
    const firstRequest = createAgentRelayClients(relayApi(), ID, {
      directReads: direct.reads,
    });
    await firstRequest.info.allMids();
    failing = false;

    const nextRequest = createAgentRelayClients(relayApi(), ID, {
      directReads: direct.reads,
    });
    expect<unknown>(await nextRequest.info.meta()).toEqual({
      from: "relay",
      type: "meta",
    });
    expect(direct.types).toEqual(["allMids"]);

    direct.reads.pausedUntil = Date.now() - 1;
    const afterPause = createAgentRelayClients(relayApi(), ID, {
      directReads: direct.reads,
    });
    expect<unknown>(await afterPause.info.meta()).toEqual({
      from: "direct",
      type: "meta",
    });
  });

  test("a failed direct read moves the request's other direct reads to the API at once", async () => {
    const api = relayApi();
    const direct = directReads(
      ({ type }, signal) =>
        type === "allMids"
          ? Promise.reject(new HttpRequestError())
          : hangsUntilAborted(undefined, signal),
      { budgetMs: 60_000 },
    );
    const { info } = createAgentRelayClients(api, ID, {
      directReads: direct.reads,
    });

    const startedAt = Date.now();
    const [meta, mids] = await Promise.all([info.meta(), info.allMids()]);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect<unknown>(meta).toEqual({ from: "relay", type: "meta" });
    expect<unknown>(mids).toEqual({ from: "relay", type: "allMids" });
  });
});
