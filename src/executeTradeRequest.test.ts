/// <reference types="bun" />
import { describe, expect, mock, test } from "bun:test";
import type { PlanStep, TradePlan } from "./shared/hyperliquidOrders";
import { ApiRequestError, HttpRequestError } from "@nktkas/hyperliquid";
import { createL1ActionHash } from "@nktkas/hyperliquid/signing";
import { recoverTypedDataAddress, serializeSignature } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  AgentApiError,
  type AgentSendBody,
  type AgentTradeRequest,
} from "./agentApi";
import { createAgentRelayClients } from "./agentRelayTransport";
import {
  type AskedRequest,
  askedRequest,
  checkAgentPlan,
  checkAgentRequest,
} from "./agentSafety";
import { executeTradeRequest, KeyApprovalRequest } from "./executeTradeRequest";

const ID = "4b7f0a52-3f1c-4a3e-9d55-0c1f3c2b9e10";
const WALLET = "0xabc0000000000000000000000000000000000001";
const OTHER_WALLET = "0xabc0000000000000000000000000000000000002";
// the agent's key, approved by WALLET; another key, approved by OTHER_WALLET
const KEY = "0x00000000000000000000000000000000000000a1";
const OTHER_KEY = "0x00000000000000000000000000000000000000a2";
const HLP = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";

const pending: AgentTradeRequest = {
  id: ID,
  status: "PENDING",
  kind: "CANCEL",
  params: { orderId: 77 },
  market: "BTC",
  walletAddress: WALLET,
  cloids: {
    main: "0x00000000000000000000000000000001",
    takeProfit: "0x00000000000000000000000000000002",
    stopLoss: "0x00000000000000000000000000000003",
  },
  plan: null,
  result: null,
};

// BTC is perp 0, xyz:NVDA is HIP-3 dex 1's second market, PURR/USDC spot pair 0
const info = {
  meta: async ({ dex }: { dex?: string }) => ({
    universe:
      dex === "xyz"
        ? [{ name: "xyz:TSLA" }, { name: "xyz:NVDA" }]
        : [{ name: "BTC" }, { name: "ETH" }],
  }),
  perpDexs: async () => [null, { name: "xyz" }],
  allMids: async ({ dex }: { dex?: string } = {}) =>
    dex === "xyz"
      ? { "xyz:NVDA": "180" }
      : {
          BTC: "100000",
          ETH: "3000",
          "PURR/USDC": "0.2",
          // YES of outcomes 9 and 10
          "#90": "0.40",
          "#100": "0.5",
        },
  spotMeta: async () => ({
    tokens: [
      { name: "USDC", index: 0 },
      { name: "PURR", index: 1 },
    ],
    universe: [{ name: "PURR/USDC", index: 0, tokens: [1, 0] }],
  }),
  userRole: async ({ user }: { user: string }) =>
    user === KEY
      ? { role: "agent", data: { user: WALLET } }
      : user === OTHER_KEY
        ? { role: "agent", data: { user: OTHER_WALLET } }
        : { role: "missing" },
  // order 88 rests as a BTC buy of 0.002 at 99000
  orderStatus: async ({ oid }: { oid: number }) =>
    oid === 88
      ? {
          status: "order",
          order: {
            order: {
              side: "B",
              limitPx: "99000",
              triggerPx: "0.0",
              sz: "0.002",
              isTrigger: false,
              reduceOnly: false,
            },
          },
        }
      : { status: "unknownOid" },
  // a 0.01 BTC short
  clearinghouseState: async () => ({
    assetPositions: [{ position: { coin: "BTC", szi: "-0.01" } }],
  }),
};

const step = (
  overrides: Partial<PlanStep> & Pick<PlanStep, "method" | "params">,
) => ({ role: "main", purpose: "test", ...overrides }) as PlanStep;

type Order = Extract<PlanStep, { method: "order" }>["params"]["orders"][number];

const limit = (
  a: number,
  b: boolean,
  p: string,
  s = "1",
  r = false,
): Order => ({ a, b, p, s, r, t: { limit: { tif: "Gtc" } } });

const trigger = (
  b: boolean,
  triggerPx: string,
  tpsl: "tp" | "sl",
  { r = true, isMarket = true, p = triggerPx } = {},
): Order => ({
  a: 0,
  b,
  p,
  s: "0",
  r,
  t: { trigger: { isMarket, triggerPx, tpsl } },
});

const orderStep = (
  orders: Order[],
  market?: string,
  overrides: Partial<Pick<PlanStep, "role" | "markets">> = {},
) =>
  step({
    method: "order",
    params: { orders, grouping: "na" },
    market,
    ...overrides,
  });

const order = (a: number, b: boolean, p: string, market?: string) =>
  orderStep([limit(a, b, p)], market);

const cancelPlan: TradePlan = {
  steps: [step({ method: "cancel", params: { cancels: [{ a: 0, o: 77 }] } })],
};

const askedCancel = askedRequest("request_cancel_order", {
  market: "BTC",
  order_id: 77,
}) as AskedRequest;

const fakeApi = (
  statuses: AgentTradeRequest["status"][],
  plan = cancelPlan,
  claimed: Partial<AgentTradeRequest> = {},
) => {
  const reads = [...statuses];
  return {
    get: mock(async () => ({ ...pending, status: reads.shift() ?? "CLAIMED" })),
    claim: mock(async () => ({
      ...pending,
      status: "CLAIMED" as const,
      plan,
      expiresAfter: 1_800_000_000_000,
      ...claimed,
    })),
    sent: mock(async () => ({ status: "CLAIMED" as const })),
    notSent: mock(async () => ({ status: "FAILED" as const })),
  };
};

const run = (
  api: ReturnType<typeof fakeApi>,
  cancel: () => Promise<unknown> = async () => ({ status: "ok" }),
  hyperliquid: object = info,
) => {
  const exchange = {
    cancel: mock(cancel),
    approveAgent: mock(async () => ({})),
  };
  return {
    exchange,
    outcome: executeTradeRequest({
      id: ID,
      asked: askedCancel,
      agentAddress: KEY,
      api: api as never,
      info: hyperliquid as never,
      exchange: exchange as never,
      sleep: async () => undefined,
    }),
  };
};

describe("executeTradeRequest", () => {
  test("claims once, sends the claimed plan with its deadline, then waits for the outcome", async () => {
    const api = fakeApi(["PENDING", "CLAIMED", "CLAIMED", "EXECUTED"]);
    const { exchange, outcome } = run(api);
    expect((await outcome).request.status).toBe("EXECUTED");
    expect(api.claim).toHaveBeenCalledTimes(1);
    expect(exchange.cancel).toHaveBeenCalledTimes(1);
    expect(exchange.cancel).toHaveBeenCalledWith(
      { cancels: [{ a: 0, o: 77 }] },
      { expiresAfter: 1_800_000_000_000 },
    );
    expect(api.sent).toHaveBeenCalledWith(ID);
    expect(api.notSent).not.toHaveBeenCalled();
  });

  test("reports a request Hyperliquid refused as never sent", async () => {
    const api = fakeApi(["PENDING", "FAILED"]);
    const { outcome } = run(api, async () => {
      throw new ApiRequestError({ status: "err", response: "never placed" });
    });
    expect((await outcome).request.status).toBe("FAILED");
    expect(api.notSent).toHaveBeenCalledTimes(1);
    expect(api.sent).not.toHaveBeenCalled();
  });

  test("leaves a request that isn't pending alone", async () => {
    const api = fakeApi(["EXECUTED"]);
    const { exchange, outcome } = run(api);
    expect((await outcome).request.status).toBe("EXECUTED");
    expect(api.claim).not.toHaveBeenCalled();
    expect(exchange.cancel).not.toHaveBeenCalled();
  });

  test("leaves approving its own key to the user", async () => {
    const api = {
      ...fakeApi([]),
      get: mock(async () => ({
        ...pending,
        kind: "APPROVE_AGENT" as const,
        params: { agentAddress: KEY, validUntil: Date.now() + 1 },
      })),
    };
    const { outcome } = run(api as never);
    await expect(outcome).rejects.toBeInstanceOf(KeyApprovalRequest);
    expect(api.claim).not.toHaveBeenCalled();
  });

  test("signs nothing from a plan it refuses, and says so", async () => {
    const unsafe: TradePlan = {
      steps: [
        step({
          method: "approveAgent",
          params: { agentAddress: KEY, agentName: "x" },
        }),
      ],
    };
    const api = fakeApi(["PENDING", "FAILED"], unsafe);
    const { exchange, outcome } = run(api);
    expect((await outcome).refused).toContain("refused by your Dreamcash MCP");
    expect(exchange.approveAgent).not.toHaveBeenCalled();
    expect(api.notSent).toHaveBeenCalledWith(
      ID,
      expect.stringContaining("refused by your Dreamcash MCP"),
    );
  });

  test("signs nothing when it can't read Hyperliquid to check the plan", async () => {
    const api = fakeApi(["PENDING", "FAILED"]);
    const { exchange, outcome } = run(api, undefined, {
      ...info,
      meta: async () => {
        throw new Error("fetch failed");
      },
    });
    expect((await outcome).refused).toContain(
      "couldn't check it against Hyperliquid: fetch failed",
    );
    expect(exchange.cancel).not.toHaveBeenCalled();
    expect(api.notSent).toHaveBeenCalledTimes(1);
  });

  test("reports a follow-up step Hyperliquid refused after the request's own action went through", async () => {
    const withFollowUp: TradePlan = {
      steps: [
        ...cancelPlan.steps,
        step({
          method: "cancel",
          params: { cancels: [{ a: 0, o: 77 }] },
          role: "follow_up",
          purpose: "remove the old stop-loss",
        }),
      ],
    };
    const api = fakeApi(["PENDING", "EXECUTED"], withFollowUp);
    const answers = [
      async () => ({ status: "ok" }),
      async () => {
        throw new ApiRequestError({ status: "err", response: "never placed" });
      },
    ];
    const { exchange, outcome } = run(api, () => answers.shift()?.() as never);
    expect(await outcome).toMatchObject({
      request: { status: "EXECUTED" },
      followUpProblem: expect.stringContaining(
        "couldn't remove the old stop-loss",
      ),
    });
    expect(exchange.cancel).toHaveBeenCalledTimes(2);
    expect(api.sent).toHaveBeenCalledWith(ID);
    expect(api.notSent).not.toHaveBeenCalled();
  });

  test("reports nothing when Hyperliquid's answer was lost", async () => {
    const api = fakeApi(["PENDING", "CLAIMED", "UNKNOWN"]);
    const { outcome } = run(api, async () => {
      throw new HttpRequestError(undefined, {
        cause: new Error("socket hang up"),
      });
    });
    expect((await outcome).request.status).toBe("UNKNOWN");
    expect(api.sent).not.toHaveBeenCalled();
    expect(api.notSent).not.toHaveBeenCalled();
  });

  test("reports nothing when Hyperliquid refused the nonce: an earlier copy may have landed", async () => {
    const api = fakeApi(["PENDING", "CLAIMED", "EXECUTED"]);
    const { exchange, outcome } = run(api, async () => {
      throw new ApiRequestError({
        status: "err",
        response: "Invalid nonce: duplicate nonce 1700000000000",
      });
    });
    expect((await outcome).request.status).toBe("EXECUTED");
    expect(exchange.cancel).toHaveBeenCalledTimes(1);
    expect(api.sent).not.toHaveBeenCalled();
    expect(api.notSent).not.toHaveBeenCalled();
  });
});

// what the API fills in for fields a call leaves out
const serverFilled = (params: Record<string, unknown>) => {
  const filled = { ...params };
  for (const [key, value] of Object.entries({
    orderType: "market",
    reduceOnly: false,
    slippagePct: 1,
    percent: 100,
    // the wallet's current mode, as the server reads it
    marginMode: "cross",
  })) {
    if (key in filled && filled[key] === undefined) filled[key] = value;
  }
  return filled;
};

describe("a market order whose repeated send was refused", () => {
  const asked = askedRequest("request_order", {
    market: "BTC",
    side: "long",
    size_usd: 1000,
    stop_loss_price: 95000,
  }) as AskedRequest;
  const entry = orderStep([limit(0, true, "101000", "0.01")], "BTC");
  const stopLoss = step({
    method: "order",
    params: {
      orders: [trigger(false, "95000", "sl")],
      grouping: "positionTpsl",
    },
    role: "follow_up",
    purpose: "set the stop-loss",
    onlyIfMainFilled: true,
  });
  const removeOldLeg = step({
    method: "cancel",
    params: { cancels: [{ a: 0, o: 5 }] },
    role: "follow_up",
    purpose: "remove the position's previous stop-loss",
    onlyIfMainFilled: true,
  });
  const outcomeOf = async (
    status: AgentTradeRequest["status"],
    result: AgentTradeRequest["result"] = null,
    steps = [entry, stopLoss, removeOldLeg],
  ) => {
    const claimed = {
      kind: asked.kind,
      params: serverFilled(asked.params),
    } as Partial<AgentTradeRequest>;
    const api = {
      ...fakeApi([], { steps }, claimed),
      get: mock(async () => ({ ...pending, ...claimed, status, result })),
    };
    api.get.mockImplementationOnce(async () => ({
      ...pending,
      ...claimed,
      status: "PENDING",
      result: null,
    }));
    const order = mock(async () => {
      throw new HttpRequestError({
        response: new Response("Sign the call with your key", { status: 401 }),
      });
    });
    const answer = await executeTradeRequest({
      id: ID,
      asked,
      agentAddress: KEY,
      api: api as never,
      info: info as never,
      exchange: { order } as never,
      sleep: async () => undefined,
    });
    expect(answer.refused).toBeUndefined();
    expect(order).toHaveBeenCalledTimes(1);
    expect(api.notSent).toHaveBeenCalledTimes(1);
    return answer;
  };
  const filled = {
    orderId: 7,
    executedSize: 0.001,
    averagePrice: 100_000,
    detail: "filled",
  };

  test("says the position is open without its stop-loss once the order shows filled", async () => {
    expect((await outcomeOf("EXECUTED", filled)).followUpProblem).toBe(
      "didn't set the stop-loss: your Dreamcash MCP never sent that step. The order went through, so the position is open without it: set it with request_set_tp_sl, or tell the user.",
    );
  });

  test("says the stop-loss was never sent while the order's outcome isn't known", async () => {
    expect((await outcomeOf("UNKNOWN")).followUpProblem).toContain(
      "never sent that step. If the order fills, the position is open without it",
    );
  });

  test("says nothing of the legs when the order never went out, or asked for none", async () => {
    expect((await outcomeOf("FAILED")).followUpProblem).toBeUndefined();
    expect(
      (await outcomeOf("EXECUTED", filled, [entry])).followUpProblem,
    ).toBeUndefined();
  });
});

describe("checkAgentPlan", () => {
  const check = (steps: PlanStep[]) => checkAgentPlan({ steps }, info as never);

  test("passes orders near the live price, on perps, HIP-3 and spot", async () => {
    await expect(
      check([
        order(0, true, "105000", "BTC"),
        order(0, false, "95000", "BTC"),
        order(110_001, true, "190", "xyz:NVDA"),
        order(10_000, true, "0.21"),
        // an outcome buy within its slippage, and a sell above the mid
        order(100_000_090, true, "0.432"),
        order(100_000_090, false, "0.5"),
        // exactly 10% over, which floats past 0.1 (0.55 / 0.5 - 1)
        order(100_000_100, true, "0.55"),
        // a buy far below the price only rests
        order(1, true, "1000", "ETH"),
      ]),
    ).resolves.toBeUndefined();
  });

  test("passes an order naming Dreamcash's builder at no fee", async () => {
    await expect(
      check([
        step({
          method: "order",
          params: {
            orders: [limit(0, true, "105000")],
            grouping: "na",
            builder: { b: "0x4950994884602d1b6c6d96e4fe30f58205c39395", f: 0 },
          },
          market: "BTC",
        }),
      ]),
    ).resolves.toBeUndefined();
  });

  test("checks each order of a close-all batch against its own market", async () => {
    const batch = [limit(0, true, "101000"), limit(110_001, false, "178")];
    await expect(check([orderStep(batch)])).resolves.toBeUndefined();
    await expect(
      check([orderStep(batch, undefined, { markets: ["BTC", "xyz:NVDA"] })]),
    ).resolves.toBeUndefined();
    await expect(
      check([orderStep(batch, undefined, { markets: ["BTC", "xyz:TSLA"] })]),
    ).rejects.toThrow("isn't xyz:TSLA");
  });

  test.each([
    [
      "a buy far above the price",
      order(0, true, "120000", "BTC"),
      "worse than the live price",
    ],
    [
      "a sell far below it",
      order(0, false, "80000", "BTC"),
      "worse than the live price",
    ],
    [
      "a step naming another market than its asset",
      order(1, true, "100000", "BTC"),
      "isn't BTC",
    ],
    [
      "an outcome priced at its whole value",
      order(100_000_090, true, "1"),
      "outcome order",
    ],
    [
      "an outcome buy far above its odds",
      order(100_000_090, true, "0.999"),
      "worse than the live price",
    ],
    [
      "an outcome with no live price",
      order(100_000_120, true, "0.5"),
      "no live price",
    ],
    [
      "an order whose price isn't a number",
      order(0, true, "NaN", "BTC"),
      "priced at NaN",
    ],
    [
      "a moved order far worse than the live price",
      step({
        method: "modify",
        params: { oid: 88, order: limit(0, true, "120000") },
        market: "BTC",
      }),
      "worse than the live price",
    ],
    [
      "a trigger set at no price",
      orderStep([trigger(false, "0", "sl")]),
      "a trigger is set at 0",
    ],
    [
      "a trigger that can open a position",
      orderStep([trigger(false, "50000", "sl", { r: false })]),
      "reduce-only",
    ],
    [
      "a trigger's limit far worse than its trigger",
      orderStep([
        trigger(false, "50000", "sl", { isMarket: false, p: "40000" }),
      ]),
      "worse than its trigger",
    ],
    [
      "an action only the user's wallet may sign",
      step({
        method: "withdraw3",
        params: { destination: WALLET, amount: "1" },
      }),
      "needs the user's own wallet",
    ],
    [
      "a vault other than HLP",
      step({
        method: "vaultTransfer",
        params: { vaultAddress: WALLET, isDeposit: true, usd: 1 },
      }),
      "only HLP",
    ],
  ])("refuses %s", async (_, unsafe, message) => {
    await expect(check([unsafe])).rejects.toThrow(message);
  });

  test("lets HLP and reduce-only triggers through", async () => {
    await expect(
      check([
        step({
          method: "vaultTransfer",
          params: { vaultAddress: HLP, isDeposit: true, usd: 1_000_000 },
        }),
        orderStep([
          trigger(false, "50000", "sl"),
          trigger(false, "50000", "sl", { isMarket: false, p: "45000" }),
        ]),
      ]),
    ).resolves.toBeUndefined();
  });
});

describe("checkAgentRequest", () => {
  // Dreamcash recorded what the call asked unless `recorded` says otherwise
  const check = (
    tool: string,
    args: Record<string, unknown>,
    steps: PlanStep[],
    {
      recorded = {},
      agentAddress = KEY,
    }: {
      recorded?: Partial<AgentTradeRequest>;
      agentAddress?: `0x${string}`;
    } = {},
  ) => {
    const asked = askedRequest(tool, args) as AskedRequest;
    return checkAgentRequest({
      claimed: {
        ...pending,
        kind: asked.kind,
        params: serverFilled(asked.params),
        ...recorded,
        plan: { steps },
      } as never,
      asked,
      agentAddress,
      info: info as never,
    });
  };

  const BTC_LONG = {
    market: "BTC",
    side: "long",
    size_usd: 1000,
    leverage: 5,
    take_profit_price: 110000,
  };
  const btcLong = ({
    entry = limit(0, true, "101000", "0.01"),
    leverage = 5,
    isCross = false,
    legs = [trigger(false, "110000", "tp")],
  } = {}) => [
    step({
      method: "updateLeverage",
      params: { asset: 0, isCross, leverage },
      role: "setup",
    }),
    orderStep([entry], "BTC"),
    orderStep(legs, undefined, { role: "follow_up" }),
    step({
      method: "cancel",
      params: { cancels: [{ a: 0, o: 5 }] },
      role: "follow_up",
    }),
  ];

  test.each([
    ["a perp order with its take-profit", "request_order", BTC_LONG, btcLong()],
    [
      "an order on a HIP-3 market named by its base",
      "request_order",
      { market: "NVDA", side: "short", size_usd: 180 },
      [orderStep([limit(110_001, false, "178", "1")], "xyz:NVDA")],
    ],
    [
      "half a position's close",
      "request_close_position",
      { market: "BTC", percent: 50 },
      [orderStep([limit(0, true, "101000", "0.005", true)], "BTC")],
    ],
    [
      "a close-all batch",
      "request_close_all",
      {},
      [
        orderStep([
          limit(0, true, "101000", "0.01", true),
          limit(110_001, false, "178", "2", true),
        ]),
      ],
    ],
    [
      "a cancel",
      "request_cancel_order",
      { market: "BTC", order_id: 77 },
      cancelPlan.steps,
    ],
    [
      "a short's stop-loss that replaces the one before it",
      "request_set_tp_sl",
      { market: "BTC", stop_loss_price: 105000 },
      [
        orderStep([trigger(true, "105000", "sl")], "BTC"),
        step({
          method: "cancel",
          params: { cancels: [{ a: 0, o: 5 }] },
          role: "follow_up",
        }),
      ],
    ],
    [
      "a moved order",
      "request_modify_order",
      { market: "BTC", order_id: 88, price: 98000 },
      [
        step({
          method: "modify",
          params: { oid: 88, order: limit(0, true, "98000", "0.002") },
          market: "BTC",
        }),
      ],
    ],
    [
      "a leverage change",
      "request_set_leverage",
      { market: "ETH", leverage: 3, margin_mode: "cross" },
      [
        step({
          method: "updateLeverage",
          params: { asset: 1, isCross: true, leverage: 3 },
        }),
      ],
    ],
    [
      "a leverage change that leaves the mode as the wallet has it",
      "request_set_leverage",
      { market: "ETH", leverage: 3 },
      [
        step({
          method: "updateLeverage",
          params: { asset: 1, isCross: true, leverage: 3 },
        }),
      ],
    ],
    [
      "margin taken out",
      "request_adjust_margin",
      { market: "BTC", amount_usd: -25 },
      [
        step({
          method: "updateIsolatedMargin",
          params: { asset: 0, isBuy: false, ntli: -25_000_000 },
        }),
      ],
    ],
    [
      "a spot buy named by its token",
      "request_spot_order",
      { market: "PURR", side: "buy", size_usd: 20 },
      [orderStep([limit(10_000, true, "0.21", "95")], "PURR/USDC")],
    ],
    [
      "a prediction buy at exactly 10% slippage",
      "request_prediction_order",
      {
        outcome_id: 10,
        side: "yes",
        action: "buy",
        size_usd: 10,
        slippage_pct: 10,
      },
      [orderStep([limit(100_000_100, true, "0.55", "18")])],
    ],
    [
      "a prediction sell of a share of the holding",
      "request_prediction_order",
      { outcome_id: 10, side: "yes", action: "sell", percent: 50 },
      [orderStep([limit(100_000_100, false, "0.48", "18")])],
    ],
    [
      "an HLP deposit",
      "request_vault_transfer",
      {
        vault_address: HLP.toUpperCase(),
        direction: "deposit",
        amount_usd: 100,
      },
      [
        step({
          method: "vaultTransfer",
          params: { vaultAddress: HLP, isDeposit: true, usd: 100_000_000 },
        }),
      ],
    ],
  ])("passes %s", async (_, tool, args, steps) => {
    await expect(check(tool, args, steps)).resolves.toBeUndefined();
  });

  test.each([
    [
      "a wallet its key doesn't trade for",
      () =>
        check("request_order", BTC_LONG, btcLong(), {
          recorded: { walletAddress: OTHER_WALLET },
        }),
      "your key trades for",
    ],
    [
      "a wallet the call named that its key doesn't trade for",
      () =>
        check(
          "request_order",
          { ...BTC_LONG, wallet: OTHER_WALLET },
          btcLong(),
        ),
      "your key trades for",
    ],
    [
      "a key Hyperliquid doesn't list as approved",
      () =>
        check("request_order", BTC_LONG, btcLong(), {
          agentAddress: "0x00000000000000000000000000000000000000a3",
        }),
      "doesn't list your key",
    ],
    [
      "another kind than asked",
      () =>
        check("request_order", BTC_LONG, btcLong(), {
          recorded: { kind: "CLOSE" },
        }),
      "isn't the one you asked for",
    ],
    [
      "a leverage the call left at its default",
      () =>
        check(
          "request_order",
          { ...BTC_LONG, leverage: undefined },
          btcLong(),
          {
            recorded: {
              params: {
                ...(askedRequest("request_order", BTC_LONG) as AskedRequest)
                  .params,
                leverage: 5,
              } as never,
            },
          },
        ),
      "isn't the one you asked for",
    ],
    [
      "a stop-loss the call didn't ask for",
      () =>
        check("request_order", BTC_LONG, btcLong(), {
          recorded: {
            params: {
              ...(askedRequest("request_order", BTC_LONG) as AskedRequest)
                .params,
              stopLossPrice: 99000,
            } as never,
          },
        }),
      "isn't the one you asked for",
    ],
    [
      "an order worth more than asked",
      () =>
        check(
          "request_order",
          BTC_LONG,
          btcLong({
            entry: limit(0, true, "101000", "0.011"),
          }),
        ),
      "over the $1000 you asked",
    ],
    [
      "an order on the other side",
      () =>
        check(
          "request_order",
          BTC_LONG,
          btcLong({
            entry: limit(0, false, "99000", "0.01"),
          }),
        ),
      "the other side",
    ],
    [
      "another leverage than asked",
      () => check("request_order", BTC_LONG, btcLong({ leverage: 20 })),
      "not the 5x isolated you asked",
    ],
    [
      "cross margin where an order's is isolated",
      () => check("request_order", BTC_LONG, btcLong({ isCross: true })),
      "it sets 5x cross",
    ],
    [
      "an order within the size asked but far worse than the live price",
      () =>
        check(
          "request_order",
          BTC_LONG,
          btcLong({ entry: limit(0, true, "120000", "0.008") }),
        ),
      "worse than the live price",
    ],
    [
      "a take-profit that trades the position's own side",
      () =>
        check(
          "request_order",
          BTC_LONG,
          btcLong({ legs: [trigger(true, "110000", "tp")] }),
        ),
      "the position's own side",
    ],
    [
      "an order on another market",
      () =>
        check("request_order", BTC_LONG, [
          orderStep([limit(1, true, "3000", "0.3")], "ETH"),
        ]),
      "which isn't BTC",
    ],
    [
      "a take-profit at another price",
      () =>
        check(
          "request_order",
          BTC_LONG,
          btcLong({
            legs: [trigger(false, "101000", "tp")],
          }),
        ),
      "triggers at 101000",
    ],
    [
      "a stop-loss nobody asked for",
      () =>
        check(
          "request_order",
          BTC_LONG,
          btcLong({
            legs: [trigger(false, "99000", "sl")],
          }),
        ),
      "you didn't ask for",
    ],
    [
      "cancels with an order that sets no legs",
      () =>
        check(
          "request_order",
          { ...BTC_LONG, take_profit_price: undefined },
          btcLong({ legs: [] }),
        ),
      "cancels orders you didn't ask to",
    ],
    [
      "a close that isn't reduce-only",
      () =>
        check("request_close_position", { market: "BTC" }, [
          orderStep([limit(0, true, "101000", "0.01")], "BTC"),
        ]),
      "isn't reduce-only",
    ],
    [
      "a close of more than the share asked",
      () =>
        check("request_close_position", { market: "BTC", percent: 50 }, [
          orderStep([limit(0, true, "101000", "0.01", true)], "BTC"),
        ]),
      "more than 50%",
    ],
    [
      "a stop-loss set by a close",
      () =>
        check("request_close_position", { market: "BTC" }, [
          orderStep(
            [
              limit(0, true, "101000", "0.01", true),
              trigger(true, "105000", "sl"),
            ],
            "BTC",
          ),
        ]),
      "sets a sl you didn't ask for",
    ],
    [
      "a close-all order that isn't reduce-only",
      () =>
        check("request_close_all", {}, [
          orderStep([limit(0, true, "101000", "0.01")]),
        ]),
      "isn't reduce-only",
    ],
    [
      "an order placed by a TP/SL request",
      () =>
        check("request_set_tp_sl", { market: "BTC", stop_loss_price: 105000 }, [
          orderStep([limit(0, true, "101000", "0.01", true)], "BTC"),
        ]),
      "not only a take-profit or stop-loss",
    ],
    [
      "a TP/SL request's stop-loss at another price",
      () =>
        check("request_set_tp_sl", { market: "BTC", stop_loss_price: 105000 }, [
          orderStep([trigger(true, "120000", "sl")], "BTC"),
        ]),
      "triggers at 120000, not 105000",
    ],
    [
      "a cancel of another order",
      () =>
        check("request_cancel_order", { market: "BTC", order_id: 77 }, [
          step({ method: "cancel", params: { cancels: [{ a: 0, o: 78 }] } }),
        ]),
      "not 77",
    ],
    [
      "a cancel that moves an order",
      () =>
        check("request_cancel_order", { market: "BTC", order_id: 77 }, [
          step({
            method: "modify",
            params: { oid: 77, order: limit(0, true, "99000") },
            market: "BTC",
          }),
        ]),
      "doesn't modify",
    ],
    ...(
      [
        [
          "a move that flips the order's side",
          { order_id: 88, price: 101000 },
          { oid: 88, order: limit(0, false, "101000", "0.002") },
          "side or kind",
        ],
        [
          "a move that grows the order",
          { order_id: 88, price: 98000 },
          { oid: 88, order: limit(0, true, "98000", "1") },
          "bigger than you asked",
        ],
        [
          "a move of another order than asked",
          { order_id: 88, price: 98000 },
          { oid: 89, order: limit(0, true, "98000", "0.002") },
          "moves order 89, not 88",
        ],
        [
          "a move of an order the account doesn't have",
          { order_id: 77, price: 98000 },
          { oid: 77, order: limit(0, true, "98000", "0.002") },
          "order 77 isn't yours",
        ],
        [
          "a move that makes the order reduce-only",
          { order_id: 88, price: 98000 },
          { oid: 88, order: limit(0, true, "98000", "0.002", true) },
          "side or kind",
        ],
        [
          "a move that turns the order into a trigger",
          { order_id: 88, price: 98000 },
          { oid: 88, order: trigger(true, "98000", "tp", { r: false }) },
          "side or kind",
        ],
        [
          "a move to another price than asked",
          { order_id: 88, price: 98000 },
          { oid: 88, order: limit(0, true, "99000", "0.002") },
          "to 99000, not 98000",
        ],
        [
          "a move worth more than the size asked",
          { order_id: 88, price: 98000, size_usd: 100 },
          { oid: 88, order: limit(0, true, "98000", "0.002") },
          "bigger than you asked",
        ],
      ] as const
    ).map(
      ([name, args, params, message]) =>
        [
          name,
          () =>
            check("request_modify_order", { market: "BTC", ...args }, [
              step({ method: "modify", params, market: "BTC" }),
            ]),
          message,
        ] as const,
    ),
    [
      "a leverage change that moves margin",
      () =>
        check(
          "request_set_leverage",
          { market: "ETH", leverage: 3, margin_mode: "cross" },
          [
            step({
              method: "updateIsolatedMargin",
              params: { asset: 1, isBuy: true, ntli: 1 },
            }),
          ],
        ),
      "doesn't updateIsolatedMargin",
    ],
    [
      "margin added where it was asked out",
      () =>
        check("request_adjust_margin", { market: "BTC", amount_usd: -25 }, [
          step({
            method: "updateIsolatedMargin",
            params: { asset: 0, isBuy: false, ntli: 25_000_000 },
          }),
        ]),
      "not $-25",
    ],
    [
      "a spot sell where a buy was asked",
      () =>
        check(
          "request_spot_order",
          { market: "PURR", side: "buy", size_usd: 20 },
          [orderStep([limit(10_000, false, "0.19", "95")], "PURR/USDC")],
        ),
      "the other side",
    ],
    [
      "a spot buy worth more than asked",
      () =>
        check(
          "request_spot_order",
          { market: "PURR", side: "buy", size_usd: 20 },
          [orderStep([limit(10_000, true, "0.21", "200")], "PURR/USDC")],
        ),
      "over the $20 you asked",
    ],
    [
      "a prediction buy worth more than asked",
      () =>
        check(
          "request_prediction_order",
          { outcome_id: 10, side: "yes", action: "buy", size_usd: 10 },
          [orderStep([limit(100_000_100, true, "0.55", "40")])],
        ),
      "over the $10 you asked",
    ],
    [
      "the yes side of an outcome where no was asked",
      () =>
        check(
          "request_prediction_order",
          { outcome_id: 10, side: "no", action: "buy", size_usd: 10 },
          [orderStep([limit(100_000_100, true, "0.55", "18")])],
        ),
      "not outcome 10 no",
    ],
    [
      "a vault withdrawal where a deposit was asked",
      () =>
        check(
          "request_vault_transfer",
          { vault_address: HLP, direction: "deposit", amount_usd: 100 },
          [
            step({
              method: "vaultTransfer",
              params: { vaultAddress: HLP, isDeposit: false, usd: 100_000_000 },
            }),
          ],
        ),
      "withdraws from vault",
    ],
    [
      "another outcome than asked",
      () =>
        check(
          "request_prediction_order",
          { outcome_id: 10, side: "yes", action: "buy", size_usd: 10 },
          [orderStep([limit(100_000_090, true, "0.42", "20")])],
        ),
      "not outcome 10 yes",
    ],
    [
      "more moved into the vault than asked",
      () =>
        check(
          "request_vault_transfer",
          { vault_address: HLP, direction: "deposit", amount_usd: 100 },
          [
            step({
              method: "vaultTransfer",
              params: { vaultAddress: HLP, isDeposit: true, usd: 200_000_000 },
            }),
          ],
        ),
      "not $100",
    ],
  ])("refuses %s", async (_, checked, message) => {
    await expect(checked()).rejects.toThrow(message);
  });
});

describe("fields the server fills in", () => {
  test("leaves what a call left out to the server, but not leverage or TP/SL", () => {
    const asked = askedRequest("request_order", {
      market: "BTC",
      side: "long",
      size_usd: 100,
    }) as AskedRequest;
    expect(asked.params).toMatchObject({
      orderType: undefined,
      reduceOnly: undefined,
      slippagePct: undefined,
      leverage: 1,
      takeProfitPrice: undefined,
    });
  });
});

describe("parallel deduplicated safety reads", () => {
  test("checks a HIP-3 close in 2 round trips (5 unique calls, not 9 sequential)", async () => {
    const freshKey = "0x00000000000000000000000000000000000000b1" as const;
    const calls: { method: string; start: number }[] = [];
    const t0 = performance.now();
    const delay = 40;
    const timed =
      <T>(method: string, value: T) =>
      async () => {
        calls.push({ method, start: performance.now() - t0 });
        await new Promise((r) => setTimeout(r, delay));
        return value;
      };

    const timedInfo = {
      userRole: timed("userRole", { role: "agent", data: { user: WALLET } }),
      perpDexs: timed("perpDexs", [null, { name: "xyz" }]),
      meta: timed("meta", {
        universe: Array.from({ length: 53 }, (_, i) => ({
          name: i === 52 ? "xyz:SP500" : `xyz:M${i}`,
        })),
      }),
      allMids: timed("allMids", { "xyz:SP500": "7100" }),
      clearinghouseState: timed("clearinghouseState", {
        assetPositions: [{ position: { coin: "xyz:SP500", szi: "0.027" } }],
      }),
      spotMeta: timed("spotMeta", { tokens: [], universe: [] }),
      orderStatus: timed("orderStatus", { status: "unknownOid" }),
    };

    const asked = askedRequest("request_close_position", {
      market: "xyz:SP500",
      percent: 100,
    }) as AskedRequest;
    const plan: TradePlan = {
      steps: [
        orderStep(
          [limit(110_052, false, "7064.1", "0.027", true)],
          "xyz:SP500",
        ),
      ],
    };

    const elapsed0 = performance.now();
    await checkAgentRequest({
      claimed: {
        ...pending,
        kind: "CLOSE",
        market: "xyz:SP500",
        params: { percent: 100, slippagePct: 1 },
        plan,
      },
      asked,
      agentAddress: freshKey,
      info: timedInfo as never,
    });
    const elapsed = performance.now() - elapsed0;

    // Exactly 5 unique reads (1 each), never 9
    const counts = Object.fromEntries(
      ["userRole", "perpDexs", "meta", "allMids", "clearinghouseState"].map(
        (m) => [m, calls.filter((c) => c.method === m).length],
      ),
    );
    expect(counts).toEqual({
      userRole: 1,
      perpDexs: 1,
      meta: 1,
      allMids: 1,
      clearinghouseState: 1,
    });
    // 2 parallel waves (~80ms), far below 5*40=200ms sequential or 9*40=360ms
    expect(elapsed).toBeLessThan(delay * 3.5);
  });
});

describe("time budget", () => {
  test("gives up before signing, aborts reads, and reports notSent when pre-sign check exceeds its budget", async () => {
    const freshKey = "0x00000000000000000000000000000000000000b2" as const;
    let aborted = false;
    const slowInfo = {
      ...info,
      userRole: async (_params: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(signal.reason ?? new Error("aborted"));
          });
        }),
    };
    const api = fakeApi(["PENDING", "FAILED"]);
    const exchange = { cancel: mock(async () => ({ status: "ok" })) };

    const outcome = await executeTradeRequest({
      id: ID,
      asked: askedCancel,
      agentAddress: freshKey,
      api: api as never,
      info: slowInfo as never,
      exchange: exchange as never,
      budgetMs: 20_000,
      preSignBudgetMs: 60,
      sleep: async () => undefined,
    });

    expect(aborted).toBe(true);
    expect(exchange.cancel).not.toHaveBeenCalled();
    expect(api.notSent).toHaveBeenCalledWith(
      ID,
      expect.stringContaining("timed out"),
    );
    expect(outcome.refused).toContain("timed out");
    expect(outcome.request.status).toBe("FAILED");
  });

  test("reads which account the key trades for on every check, never from an earlier answer", async () => {
    const roles: string[] = [];
    const counting = {
      ...info,
      userRole: async (params: { user: string }) => {
        roles.push(params.user);
        return info.userRole(params);
      },
    };
    for (let i = 0; i < 2; i++) {
      const { outcome } = run(
        fakeApi(["PENDING", "EXECUTED"]),
        undefined,
        counting,
      );
      expect((await outcome).refused).toBeUndefined();
    }
    expect(roles).toEqual([KEY, KEY]);
  });

  test.each([
    ["a short check reads through the API alone", 12_000, false],
    ["a long check reads Hyperliquid first", 30_000, true],
  ])("%s", async (_label, budgetMs, readsDirect) => {
    let directReads = 0;
    const directFirst = {
      ...info,
      userRole: async (...args: Parameters<typeof info.userRole>) => {
        directReads += 1;
        return info.userRole(...args);
      },
    };
    const api = fakeApi(["PENDING", "EXECUTED"]);
    const exchange = { cancel: mock(async () => ({ status: "ok" })) };

    const outcome = await executeTradeRequest({
      id: ID,
      asked: askedCancel,
      agentAddress: KEY,
      api: api as never,
      info: directFirst as never,
      relayInfo: info as never,
      exchange: exchange as never,
      budgetMs,
      sleep: async () => undefined,
    });

    expect(outcome.refused).toBeUndefined();
    expect(exchange.cancel).toHaveBeenCalledTimes(1);
    expect(directReads > 0).toBe(readsDirect);
  });

  test("reports notSent without signing when total budget is already exhausted after claim", async () => {
    const api = fakeApi(["PENDING", "FAILED"]);
    const exchange = { cancel: mock(async () => ({ status: "ok" })) };

    const outcome = await executeTradeRequest({
      id: ID,
      asked: askedCancel,
      agentAddress: KEY,
      api: api as never,
      info: info as never,
      exchange: exchange as never,
      budgetMs: 1_000,
      sleep: async () => undefined,
    });

    expect(exchange.cancel).not.toHaveBeenCalled();
    expect(api.notSent).toHaveBeenCalledWith(
      ID,
      expect.stringContaining("ran out of time before signing"),
    );
    expect(outcome.refused).toContain("ran out of time before signing");
  });
});

describe("agentRelayTransport", () => {
  test("signs locally and relays info and multi-step exchange calls through the API without leaking keys", async () => {
    const agent = privateKeyToAccount(generatePrivateKey());
    const infoPayloads: Record<string, unknown>[] = [];
    const sendBodies: AgentSendBody[] = [];

    const plan: TradePlan = {
      steps: [
        step({
          method: "updateLeverage",
          params: { asset: 110_001, isCross: false, leverage: 2 },
          role: "setup",
        }),
        orderStep([limit(110_001, true, "182", "1")], "xyz:NVDA"),
      ],
    };
    const asked = askedRequest("request_order", {
      market: "xyz:NVDA",
      side: "long",
      size_usd: 180,
      leverage: 2,
    }) as AskedRequest;
    const claimedReq = {
      ...pending,
      kind: "ORDER" as const,
      market: "xyz:NVDA",
      params: {
        side: "long" as const,
        sizeUsd: 180,
        orderType: "market" as const,
        leverage: 2,
        reduceOnly: false,
        slippagePct: 1,
      },
      status: "CLAIMED" as const,
      plan,
      expiresAfter: Date.now() + 60_000,
    };

    const relayApi = {
      get: mock(async () =>
        sendBodies.length > 0
          ? { ...claimedReq, status: "EXECUTED" as const }
          : { ...claimedReq, status: "PENDING" as const },
      ),
      claim: mock(async () => claimedReq),
      sent: mock(async () => ({ status: "CLAIMED" as const })),
      notSent: mock(async () => ({ status: "FAILED" as const })),
      hlInfo: mock(async (_id: string, payload: Record<string, unknown>) => {
        infoPayloads.push(payload);
        switch (payload.type) {
          case "userRole":
            return { role: "agent", data: { user: WALLET } };
          case "perpDexs":
            return [null, { name: "xyz" }];
          case "meta":
            return {
              universe:
                payload.dex === "xyz"
                  ? [{ name: "xyz:TSLA" }, { name: "xyz:NVDA" }]
                  : [{ name: "BTC" }],
            };
          case "allMids":
            return payload.dex === "xyz"
              ? { "xyz:NVDA": "180" }
              : { BTC: "100000" };
          case "clearinghouseState":
            return {
              assetPositions: [{ position: { coin: "xyz:NVDA", szi: "1" } }],
            };
          default:
            throw new Error(`unexpected info type ${String(payload.type)}`);
        }
      }),
      hlSend: mock(async (_id: string, body: AgentSendBody) => {
        sendBodies.push(body);
        if (body.stepIndex === 0) {
          return { status: "ok", response: { type: "default" } };
        }
        return {
          status: "ok",
          response: {
            type: "order",
            data: {
              statuses: [{ filled: { totalSz: "1", avgPx: "180", oid: 55 } }],
            },
          },
        };
      }),
    };

    const { info: relayInfo, exchangeSignedBy } = createAgentRelayClients(
      relayApi as never,
      ID,
    );
    const outcome = await executeTradeRequest({
      id: ID,
      asked,
      agentAddress: agent.address,
      api: relayApi as never,
      info: relayInfo,
      exchange: exchangeSignedBy(agent),
      sleep: async () => undefined,
    });

    expect(outcome.request.status).toBe("EXECUTED");
    expect(infoPayloads.map((p) => p.type).sort()).toEqual([
      "allMids",
      "meta",
      "perpDexs",
      "userRole",
    ]);
    expect(sendBodies).toHaveLength(2);
    expect(sendBodies.map((b) => b.stepIndex)).toEqual([0, 1]);

    // Verify exact allowed keys and cryptographic signer of every relayed step
    for (const sent of sendBodies) {
      expect(Object.keys(sent).sort()).toEqual([
        "action",
        "expiresAfter",
        "nonce",
        "signature",
        "stepIndex",
      ]);
      const connectionId = createL1ActionHash({
        action: sent.action,
        nonce: sent.nonce,
        expiresAfter: sent.expiresAfter,
      });
      const signer = await recoverTypedDataAddress({
        domain: {
          name: "Exchange",
          version: "1",
          chainId: 1337,
          verifyingContract: "0x0000000000000000000000000000000000000000",
        },
        types: {
          Agent: [
            { name: "source", type: "string" },
            { name: "connectionId", type: "bytes32" },
          ],
        },
        primaryType: "Agent",
        message: { source: "a", connectionId },
        signature: serializeSignature({
          r: sent.signature.r,
          s: sent.signature.s,
          v: BigInt(sent.signature.v),
        }),
      });
      expect(signer.toLowerCase()).toBe(agent.address.toLowerCase());
    }
  });

  test("treats 4xx relay refusal as notSent and 502 exchange_answer_lost as unknown outcome", async () => {
    const agent = privateKeyToAccount(generatePrivateKey());
    const baseApi = (sendErr: Error) => {
      const api = fakeApi(["PENDING", "CLAIMED", "UNKNOWN"]);
      return {
        ...api,
        hlInfo: mock(async (_id: string, payload: Record<string, unknown>) => {
          if (payload.type === "userRole") {
            return { role: "agent", data: { user: WALLET } };
          }
          if (payload.type === "meta") return { universe: [{ name: "BTC" }] };
          return {};
        }),
        hlSend: mock(async () => {
          throw sendErr;
        }),
      };
    };

    const refusedApi = baseApi(
      new AgentApiError("action mismatch", 409, "action_mismatch"),
    );
    const refusedClients = createAgentRelayClients(refusedApi as never, ID);
    await executeTradeRequest({
      id: ID,
      asked: askedCancel,
      agentAddress: agent.address,
      api: refusedApi as never,
      info: refusedClients.info,
      exchange: refusedClients.exchangeSignedBy(agent),
      sleep: async () => undefined,
    });
    expect(refusedApi.notSent).toHaveBeenCalledWith(
      ID,
      expect.stringContaining("action mismatch"),
    );

    const lostApi = baseApi(
      new AgentApiError(
        "Hyperliquid's answer was lost",
        502,
        "exchange_answer_lost",
      ),
    );
    const lostClients = createAgentRelayClients(lostApi as never, ID);
    const lostOutcome = await executeTradeRequest({
      id: ID,
      asked: askedCancel,
      agentAddress: agent.address,
      api: lostApi as never,
      info: lostClients.info,
      exchange: lostClients.exchangeSignedBy(agent),
      sleep: async () => undefined,
    });
    expect(lostApi.notSent).not.toHaveBeenCalled();
    expect(lostApi.sent).not.toHaveBeenCalled();
    expect(lostOutcome.request.status).toBe("UNKNOWN");
  });
});
