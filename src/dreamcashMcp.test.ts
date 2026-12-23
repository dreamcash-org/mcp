/// <reference types="bun" />
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AI_AGENT_SIGNATURE_HEADER,
  AI_AGENT_TIMESTAMP_HEADER,
  AI_CLIENT_NAME_MAX_LENGTH,
  aiAgentRequestMessage,
  RENEW_KEY_META,
} from "./shared/constants";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { HttpRequestError, type IRequestTransport } from "@nktkas/hyperliquid";
import { type Hex, recoverMessageAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { agentApi, checkedApiUrl } from "./agentApi";
import {
  KEY_FILE_ONLY,
  type KeyStore,
  KeyUnreadable,
  newAgentAccount,
  pendingKeyFile,
  renewalKeyFile,
  storedAgentAccount,
} from "./agentKey";
import {
  createDreamcashServer,
  fillTotalsOf,
  legsFromFill,
  legsSetBy,
  tradeRequestToExecute,
  withExecution,
  withField,
  withoutRenewSignal,
} from "./dreamcashServer";
import { signedFetch } from "./signedFetch";
import toolDefinitions from "./toolDefinitions.json" with { type: "json" };
import { DREAMCASH_MCP_VERSION } from "./version";

const dirs: string[] = [];
const keyFile = async () => {
  const dir = await mkdtemp(join(tmpdir(), "dreamcash-mcp-"));
  dirs.push(dir);
  return join(dir, "nested", "agent-key.json");
};

// the pre-sign check falls back to the API's /info relay when Hyperliquid fails
const UNREACHABLE_HYPERLIQUID: IRequestTransport = {
  isTestnet: false,
  request: async () => {
    throw new HttpRequestError();
  },
};

const realFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = realFetch;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true })));
});

describe("the agent's key", () => {
  test("is created only when asked, readable by its owner only, and kept", async () => {
    const file = await keyFile();
    expect(await storedAgentAccount(file)).toBeUndefined();
    const created = await newAgentAccount(file);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await storedAgentAccount(file))?.address).toBe(created.address);
  });

  test("is never written through a link planted where it's written", async () => {
    const file = await keyFile();
    const elsewhere = join(dirname(dirname(file)), "taken.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(elsewhere, "");
    await symlink(elsewhere, `${file}.tmp`);
    const created = await newAgentAccount(file);
    expect(await readFile(elsewhere, "utf8")).toBe("");
    expect((await storedAgentAccount(file))?.address).toBe(created.address);
  });

  test("is replaced by a new pairing's fresh key", async () => {
    const file = await keyFile();
    const first = await newAgentAccount(file);
    const fresh = await newAgentAccount(file);
    expect(fresh.address).not.toBe(first.address);
    expect((await storedAgentAccount(file))?.address).toBe(fresh.address);
  });

  test("that can't be read is an error, never a missing key", async () => {
    const halfWritten = await keyFile();
    await mkdir(dirname(halfWritten), { recursive: true });
    await writeFile(halfWritten, '{"privateKey": "0xab');
    await expect(storedAgentAccount(halfWritten)).rejects.toBeInstanceOf(
      KeyUnreadable,
    );
    const directory = await keyFile();
    await mkdir(directory, { recursive: true });
    await expect(storedAgentAccount(directory)).rejects.toBeInstanceOf(
      KeyUnreadable,
    );
  });
});

describe("the Dreamcash API it calls", () => {
  test("is https, or plain http only on this machine", () => {
    expect(checkedApiUrl("https://api.dreamcash.xyz")).toBe(
      "https://api.dreamcash.xyz/",
    );
    expect(checkedApiUrl("http://127.0.0.1:5001")).toBe(
      "http://127.0.0.1:5001/",
    );
    expect(checkedApiUrl("http://localhost:5001")).toBe(
      "http://localhost:5001/",
    );
    expect(() => checkedApiUrl("http://api.dreamcash.xyz")).toThrow("https");
    expect(() => checkedApiUrl("ws://localhost:5001")).toThrow("https");
  });

  test("gets the name the user sees cut to what Dreamcash takes", async () => {
    const bodies: { clientName: string }[] = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ connectionId: "c" });
    }) as typeof fetch;
    const key = privateKeyToAccount(generatePrivateKey());
    await agentApi("https://api.dreamcash.test", key).pair(
      "K7QM2P",
      "An agent with a very long name ".repeat(4),
    );
    expect(bodies[0]?.clientName).toHaveLength(AI_CLIENT_NAME_MAX_LENGTH);
  });
});

describe("signedFetch", () => {
  test("signs the method, path, moment and exact body as the API checks them", async () => {
    const key = privateKeyToAccount(generatePrivateKey());
    const sent: Request[] = [];
    globalThis.fetch = mock(async (url: URL, init: RequestInit) => {
      sent.push(new Request(url, init));
      return Response.json({});
    }) as never;

    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    await signedFetch(key)("https://api.example/mcp?ignored=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

    const [request] = sent;
    const signer = await recoverMessageAddress({
      message: aiAgentRequestMessage({
        method: "POST",
        path: "/mcp",
        timestampMs: Number(request?.headers.get(AI_AGENT_TIMESTAMP_HEADER)),
        bodySha256: createHash("sha256").update(body).digest("hex"),
      }),
      signature: request?.headers.get(
        AI_AGENT_SIGNATURE_HEADER,
      ) as `0x${string}`,
    });
    expect(signer).toBe(key.address);
    expect(request?.headers.get("content-type")).toBe("application/json");
  });

  test("refuses a body it can't hash as sent", async () => {
    const key = privateKeyToAccount(generatePrivateKey());
    await expect(
      signedFetch(key)("https://api.example/mcp", {
        method: "POST",
        body: new Uint8Array([1]),
      }),
    ).rejects.toThrow("as text");
  });
});

describe("withExecution", () => {
  const request = {
    request_id: "r-1",
    status: "pending",
    execute_with_agent_key: true,
  };
  const textOf = (value: unknown) => [
    { type: "text" as const, text: JSON.stringify(value) },
  ];
  const merged = (executed: object) =>
    withExecution(textOf(request), executed).map((block) =>
      block.type === "text" ? JSON.parse(block.text) : block,
    );

  test("puts what the key did in the request's own answer, its status first", () => {
    const executed = { status: "executed", result: { orderId: 7 } };
    expect(merged(executed)).toEqual([
      {
        request_id: "r-1",
        status: "executed",
        executed_with_your_key: executed,
      },
    ]);
  });

  test("leaves the status as it was when the key placed nothing", () => {
    const executed = { placed: false, error: { code: "user_approves_key" } };
    expect(merged(executed)).toEqual([
      {
        request_id: "r-1",
        status: "pending",
        executed_with_your_key: executed,
      },
    ]);
  });

  test("leaves an answer that asked no key to carry it out alone", () => {
    const plain = textOf({ request_id: "r-2", status: "pending" });
    expect(withExecution(plain, { status: "executed" })).toEqual(plain);
  });
});

describe("fillTotalsOf", () => {
  const textOf = (value: unknown) => [
    { type: "text" as const, text: JSON.stringify(value) },
  ];

  test("reads a filled trade's realized PnL and fees from get_trade_request", () => {
    const readBack = textOf({
      status: "executed",
      result: {
        order_id: 1,
        realized_pnl_usd: -0.0132,
        fees_usd: 0.0268,
        dreamcash_part_of_fees_usd: 0.0134,
        net_pnl_usd: -0.04,
        executed_size: 0.0088,
      },
    });
    // every USD figure the API gives, a new one included; ids and sizes stay out
    expect(fillTotalsOf(readBack)).toEqual({
      realized_pnl_usd: -0.0132,
      fees_usd: 0.0268,
      dreamcash_part_of_fees_usd: 0.0134,
      net_pnl_usd: -0.04,
    });
  });

  test("gives nothing before the fills show, or for an answer it can't read", () => {
    expect(
      fillTotalsOf(textOf({ status: "executed", result: { order_id: 1 } })),
    ).toBeUndefined();
    expect(
      fillTotalsOf(textOf({ status: "failed", result: null })),
    ).toBeUndefined();
    expect(fillTotalsOf([{ type: "text", text: "not json" }])).toBeUndefined();
  });
});

describe("tradeRequestToExecute", () => {
  const answer = (value: unknown, isError = false) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    isError,
  });
  const marked = answer({ request_id: "r-1", execute_with_agent_key: true });
  const ORDER_ARGS = { market: "BTC", side: "long", size_usd: 20 };

  test("picks out the request its own request_* call made, with what it asked", () => {
    expect(tradeRequestToExecute("request_order", ORDER_ARGS, marked)).toEqual({
      id: "r-1",
      asked: expect.objectContaining({
        kind: "ORDER",
        market: "BTC",
        params: expect.objectContaining({ side: "long", sizeUsd: 20 }),
      }),
    });
  });

  test("leaves anything else alone", () => {
    for (const tool of [
      "get_account",
      "request_withdraw",
      "request_spot_perp_transfer",
      "request_autonomous_trading",
      "toString",
    ]) {
      expect(tradeRequestToExecute(tool, ORDER_ARGS, marked)).toBeUndefined();
    }
    expect(
      tradeRequestToExecute(
        "request_order",
        ORDER_ARGS,
        answer({ request_id: "r-1" }),
      ),
    ).toBeUndefined();
    expect(
      tradeRequestToExecute(
        "request_order",
        ORDER_ARGS,
        answer({ request_id: "r-1", execute_with_agent_key: true }, true),
      ),
    ).toBeUndefined();
    expect(
      tradeRequestToExecute("request_order", ORDER_ARGS, {
        content: [{ type: "text", text: "not json" }],
      }),
    ).toBeUndefined();
  });
});

describe("legsFromFill", () => {
  const ORDER_ARGS = {
    market: "BTC",
    side: "long",
    size_usd: 20,
    stop_loss_pct: 5,
    take_profit_pct: 10,
  };
  const askedOf = (args: Record<string, unknown>) => {
    const asked = tradeRequestToExecute("request_order", args, {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            request_id: "r-1",
            execute_with_agent_key: true,
          }),
        },
      ],
    })?.asked;
    if (!asked) throw new Error("not a request to carry out");
    return asked;
  };
  const filled = (averagePrice: number | null) => ({
    status: "executed",
    result: { orderId: 7, executedSize: 0.0002, averagePrice, detail: null },
  });

  test("prices a long's legs from its average fill, as request_set_tp_sl takes them", () => {
    expect(askedOf(ORDER_ARGS).params).toMatchObject({
      stopLossPct: 5,
      takeProfitPct: 10,
    });
    const legs = legsFromFill("r-1", askedOf(ORDER_ARGS), filled(100_000));
    expect(legs).toEqual({
      call: {
        market: "BTC",
        take_profit_price: 110_000,
        stop_loss_price: 95_000,
        idempotency_key: "legs-from-fill-r-1",
      },
    });
  });

  test("mirrors them for a short, and keeps the wallet the order named", () => {
    const legs = legsFromFill(
      "r-1",
      askedOf({ ...ORDER_ARGS, side: "short", wallet: "0xabc" }),
      filled(100_000),
    );
    expect(legs).toEqual({
      call: expect.objectContaining({
        wallet: "0xabc",
        take_profit_price: 90_000,
        stop_loss_price: 105_000,
      }),
    });
  });

  test("warns, setting nothing, while the fill or its price isn't known", () => {
    for (const executed of [
      { status: "claimed", result: null },
      filled(null),
    ]) {
      const legs = legsFromFill("r-1", askedOf(ORDER_ARGS), executed);
      expect(legs).toEqual({ problem: expect.stringContaining("has none") });
    }
  });

  test("sets nothing for an order that asked none, didn't fill or wasn't placed", () => {
    const { stop_loss_pct, take_profit_pct, ...noLegs } = ORDER_ARGS;
    expect(
      legsFromFill("r-1", askedOf(noLegs), filled(100_000)),
    ).toBeUndefined();
    expect(
      legsFromFill("r-1", askedOf(ORDER_ARGS), {
        status: "failed",
        result: null,
      }),
    ).toBeUndefined();
    expect(
      legsFromFill("r-1", askedOf(ORDER_ARGS), { placed: false }),
    ).toBeUndefined();
  });

  test("says the legs are set only once request_set_tp_sl's request executed", () => {
    const call = { take_profit_price: 110_000, stop_loss_price: 95_000 };
    const answer = (value: unknown, isError = false) => ({
      content: [{ type: "text" as const, text: JSON.stringify(value) }],
      isError,
    });
    expect(legsSetBy(call, answer({ status: "executed" }))).toEqual({
      set: true,
      ...call,
      request: { status: "executed" },
    });
    for (const result of [
      answer({ status: "claimed" }),
      answer({ error: { code: "plan_refused" } }, true),
    ]) {
      expect(legsSetBy(call, result)).toMatchObject({
        set: false,
        warning: expect.stringContaining("has none"),
      });
    }
  });

  test("adds the outcome to the order's own answer", () => {
    const content = withField(
      [{ type: "text", text: JSON.stringify({ status: "executed" }) }],
      "legs_from_fill",
      { set: true },
    );
    expect(JSON.parse((content[0] as { text: string }).text)).toEqual({
      status: "executed",
      legs_from_fill: { set: true },
    });
  });
});

describe("the MCP an agent talks to", () => {
  const servers: { stop: () => unknown }[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop();
  });

  // an agent talking to this package over MCP, in memory
  const agentOf = async ({
    apiUrl,
    keyFile,
    keyStore = KEY_FILE_ONLY,
    clientInfo = { name: "test-agent", version: "0" },
    hyperliquidReads = UNREACHABLE_HYPERLIQUID,
  }: {
    apiUrl: string;
    keyFile: string;
    keyStore?: KeyStore;
    hyperliquidReads?: IRequestTransport;
    clientInfo?: { name: string; version: string };
  }) => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createDreamcashServer({
      apiUrl,
      keyFile,
      keyStore,
      hyperliquidReads,
    }).connect(serverSide);
    const client = new Client(clientInfo);
    let toolListChanges = 0;
    client.setNotificationHandler("notifications/tools/list_changed", () => {
      toolListChanges += 1;
    });
    await client.connect(clientSide);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: { type: string; text: string }[];
      };
      const [body, carriedOut] = result.content.map((block) =>
        JSON.parse(block.text),
      );
      return { isError: result.isError === true, body, carriedOut };
    };
    return { client, call, toolListChanges: () => toolListChanges };
  };

  // nothing listens on port 1
  const NOWHERE = "http://127.0.0.1:1";

  const signerOf = async (request: Request) => {
    const body = await request.text();
    return recoverMessageAddress({
      message: aiAgentRequestMessage({
        method: request.method,
        path: new URL(request.url).pathname,
        timestampMs: Number(request.headers.get(AI_AGENT_TIMESTAMP_HEADER)),
        bodySha256: createHash("sha256").update(body).digest("hex"),
      }),
      signature: request.headers.get(AI_AGENT_SIGNATURE_HEADER) as Hex,
    }).catch(() => "unsigned");
  };

  // the code the user's app shows
  const APP_CODE = "K7QM2P";

  // Dreamcash as the package sees it: pairing by the app's code, its MCP
  // tools for the keys that paired, and one trade request
  const fakeDreamcash = ({
    tools = {},
    tradeRequest = {},
    onTradeRequest,
    refuseCodes = false,
  }: {
    tools?: Record<string, unknown>;
    tradeRequest?: object;
    onTradeRequest?: (
      method: string,
      pathname: string,
      body: Record<string, unknown>,
    ) => Response | Promise<Response>;
    // whether this Dreamcash refuses new keys a code (too many asked from here)
    refuseCodes?: boolean;
  }) => {
    const approved = new Set<string>();
    // keys whose connection the user removed
    const revoked = new Set<string>();
    // the keys that asked for a link
    const linkedKeys: string[] = [];
    // what pairing and link requests sent
    const bodies: Record<string, unknown>[] = [];
    // clientInfo reported on upstream MCP initialize
    const initializedClients: { name?: string; version?: string }[] = [];
    const spentCodes = new Set<string>();
    const seenSignatures = new Set<string>();
    const calls: string[] = [];
    // who signed each call
    const signedBy: string[] = [];
    // a renewal the user asked for by tapping Renew, as Dreamcash keeps it
    const renewal: {
      asked: boolean;
      newKey?: string;
      refuse?: string;
      approveAfterStatusRead?: boolean;
    } = { asked: false };
    const approveRenewal = () => {
      approved.clear();
      if (renewal.newKey) approved.add(renewal.newKey);
      renewal.asked = false;
      renewal.newKey = undefined;
    };
    const mcp = createMcpHandler(
      () => {
        const server = new McpServer({ name: "dreamcash", version: "0" });
        for (const [name, answer] of Object.entries(tools)) {
          server.registerTool(
            name,
            { description: name, inputSchema: z.object({}) },
            async () => ({
              content: [{ type: "text", text: JSON.stringify(answer) }],
              ...(renewal.asked &&
                !renewal.newKey && { _meta: { [RENEW_KEY_META]: true } }),
            }),
          );
        }
        return server;
      },
      { responseMode: "json" },
    );
    const api = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        const signer = await signerOf(request.clone());
        calls.push(`${request.method} ${pathname}`);
        signedBy.push(`${request.method} ${pathname} ${signer}`);
        // as Dreamcash does: a signature seen before is a replay
        const signature = request.headers.get(AI_AGENT_SIGNATURE_HEADER) ?? "";
        if (request.method !== "GET" && seenSignatures.has(signature)) {
          return new Response(null, { status: 401 });
        }
        seenSignatures.add(signature);
        if (pathname === "/api/ai-agent/key-renewal") {
          if (request.method === "GET") {
            const status = approved.has(signer)
              ? "approved"
              : signer === renewal.newKey
                ? "waiting"
                : "ended";
            if (renewal.approveAfterStatusRead) {
              renewal.approveAfterStatusRead = false;
              approveRenewal();
            }
            return Response.json({ status });
          }
          if (!approved.has(signer)) {
            return new Response(null, { status: 401 });
          }
          const { agentAddress } = (await request.json()) as {
            agentAddress: string;
          };
          // as Dreamcash does: only after Renew, and one new key at a time
          const refusal =
            renewal.refuse ??
            (!renewal.asked
              ? "key_renewal_not_asked"
              : renewal.newKey && renewal.newKey !== agentAddress
                ? "key_renewal_pending"
                : undefined);
          if (refusal) {
            return Response.json(
              {
                message: "Refused.",
                code: refusal,
                error: {
                  code: refusal,
                  what_happened: "Refused.",
                  what_to_do: "Tell the user.",
                  can_retry: "no",
                },
              },
              { status: 409 },
            );
          }
          renewal.newKey = agentAddress;
          return Response.json({
            requestId: "renewal-1",
            keyEnding: agentAddress.slice(-4).toLowerCase(),
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
          });
        }
        if (pathname === "/api/ai-agent/links/pair") {
          const body = (await request.json()) as { code: string };
          bodies.push(body);
          const { code } = body;
          // as Dreamcash does: the app's code pairs once
          if (code !== APP_CODE || spentCodes.has(code)) {
            return Response.json(
              {
                message: "That code isn't valid.",
                code: "code_invalid",
                error: {
                  code: "code_invalid",
                  what_happened: "That code isn't valid.",
                  what_to_do: "Ask the user for the code their app shows.",
                  can_retry: "after_user_action",
                },
              },
              { status: 409 },
            );
          }
          spentCodes.add(code);
          approved.add(signer);
          return Response.json({ connectionId: "connection-1" });
        }
        if (pathname === "/api/ai-agent/links/request") {
          bodies.push((await request.json()) as Record<string, unknown>);
          // as Dreamcash does: only a key no connection ever named gets a code
          if (refuseCodes) {
            return Response.json(
              {
                message: "Too many.",
                code: "too_many_links",
                error: {
                  code: "too_many_links",
                  what_happened: "Too many.",
                  what_to_do: "Wait 15 minutes.",
                  can_retry: "after_user_action",
                },
              },
              { status: 429 },
            );
          }
          if (approved.has(signer) || revoked.has(signer)) {
            return Response.json(
              { message: "This key is paired.", code: "key_already_paired" },
              { status: 409 },
            );
          }
          linkedKeys.push(signer);
          return Response.json({
            code: `CODE${String(linkedKeys.length).padStart(2, "2")}`,
            url: `https://dreamcash.test/ai/link#token-${linkedKeys.length}`,
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          });
        }
        if (!approved.has(signer)) return new Response(null, { status: 401 });
        if (pathname === "/mcp") {
          const clone = request.clone();
          const parsed = (await clone.json().catch(() => undefined)) as
            | {
                method?: string;
                params?: { clientInfo?: { name?: string; version?: string } };
              }
            | undefined;
          if (parsed?.method === "initialize" && parsed.params?.clientInfo) {
            initializedClients.push(parsed.params.clientInfo);
          }
          return mcp.fetch(request);
        }
        if (onTradeRequest && pathname.includes("/trade-requests/")) {
          const parsed =
            request.method === "POST"
              ? ((await request.json().catch(() => ({}))) as Record<
                  string,
                  unknown
                >)
              : {};
          return onTradeRequest(request.method, pathname, parsed);
        }
        return Response.json(tradeRequest);
      },
    });
    servers.push(api);
    return {
      url: `http://127.0.0.1:${api.port}`,
      approved,
      calls,
      signedBy,
      linkedKeys,
      bodies,
      initializedClients,
      renewal,
      approveRenewal,
      // the user disconnected this key in their app
      revoke: (key: string) => {
        approved.delete(key);
        revoked.add(key);
      },
    };
  };

  test("a call before pairing says to connect first", async () => {
    const { call } = await agentOf({
      apiUrl: NOWHERE,
      keyFile: await keyFile(),
    });
    expect(await call("get_account")).toMatchObject({
      isError: true,
      body: {
        error: expect.objectContaining({
          code: "not_connected",
          can_retry: "after_user_action",
        }),
      },
    });
  });

  test("an unreachable Dreamcash is told to the user once, never retried in a loop, and every tool is still listed", async () => {
    const file = await keyFile();
    await newAgentAccount(file);
    const { client, call } = await agentOf({ apiUrl: NOWHERE, keyFile: file });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "connect_dreamcash",
      ...toolDefinitions.map((tool) => tool.name),
    ]);
    expect(await call("connect_dreamcash")).toMatchObject({
      isError: true,
      body: {
        error: {
          code: "dreamcash_unreachable",
          can_retry: "after_user_action",
          what_to_do: expect.stringContaining(
            "Don't repeat the call in a loop",
          ),
        },
      },
    });
  });

  test("a key it can't save is the user's to fix", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dreamcash-mcp-"));
    dirs.push(dir);
    const blocker = join(dir, "a-file");
    await writeFile(blocker, "");
    const { call } = await agentOf({
      apiUrl: NOWHERE,
      // a directory can't be made under a file
      keyFile: join(blocker, "agent-key.json"),
    });
    expect(await call("connect_dreamcash", { code: "K7QM2P" })).toMatchObject({
      isError: true,
      body: {
        error: {
          code: "key_not_saved",
          tell_the_user: expect.stringContaining("DREAMCASH_AGENT_KEY_FILE"),
        },
      },
    });
  });

  test("a key it can't read is the user's to fix, and stays as it was", async () => {
    const file = await keyFile();
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '{"privateKey": "0xab');
    const { call } = await agentOf({ apiUrl: NOWHERE, keyFile: file });
    expect(await call("connect_dreamcash")).toMatchObject({
      isError: true,
      body: {
        error: {
          code: "key_unreadable",
          tell_the_user: expect.stringContaining(file),
          can_retry: "after_user_action",
        },
      },
    });
    expect(await readFile(file, "utf8")).toBe('{"privateKey": "0xab');
  });

  test("a key its keychain won't give back is the user's to fix, and never makes a new one", async () => {
    const file = await keyFile();
    const calls: string[][] = [];
    const lockedKeychain: KeyStore = {
      sealWith: "keychain",
      service: "dreamcash-mcp-test",
      env: {},
      run: async (_command, args, input = "") => {
        calls.push(args[0] === "-i" ? input.split(" ").slice(0, 1) : args);
        return {
          code: 36,
          stdout: "",
          stderr: "User interaction is not allowed.",
        };
      },
    };
    const { address } = privateKeyToAccount(generatePrivateKey());
    await mkdir(dirname(file), { recursive: true });
    // the keychain file is there; the keychain in it is locked
    const keychain = join(dirname(file), "login.keychain-db");
    await writeFile(keychain, "");
    const record = JSON.stringify({
      address,
      store: "keychain",
      keychain,
      createdAt: "",
    });
    await writeFile(file, record);
    const { call } = await agentOf({
      apiUrl: NOWHERE,
      keyFile: file,
      keyStore: lockedKeychain,
    });
    expect(await call("connect_dreamcash", { code: "K7QM2P" })).toMatchObject({
      isError: true,
      body: {
        error: {
          code: "key_unreadable",
          tell_the_user: expect.stringContaining("unlock-keychain"),
        },
      },
    });
    // nor does it count as lost: no new key asks for a link
    expect((await call("connect_dreamcash")).body.error.code).toBe(
      "key_unreadable",
    );
    expect(calls.flat()).not.toContain("add-generic-password");
    expect(await readFile(file, "utf8")).toBe(record);
    expect(await storedAgentAccount(pendingKeyFile(file))).toBeUndefined();
  });

  test("Dreamcash's own guidance on a refusal reaches the agent as it was sent", async () => {
    const guidance = {
      code: "code_invalid",
      what_happened: "That code isn't valid.",
      what_to_do: "Ask the user for the code their app shows.",
      can_retry: "after_user_action",
    };
    const api = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json(
          {
            message: guidance.what_happened,
            code: guidance.code,
            error: guidance,
          },
          { status: 409 },
        ),
    });
    servers.push(api);
    const { call } = await agentOf({
      apiUrl: `http://127.0.0.1:${api.port}`,
      keyFile: await keyFile(),
    });
    expect(await call("connect_dreamcash", { code: "AAAAAA" })).toEqual({
      isError: true,
      body: { error: guidance },
      carriedOut: undefined,
    });
  });

  // Grok's client keeps the first tools/list and never lists again, whatever
  // tools/list_changed says
  test("a client that keeps its first tool list calls every tool once paired", async () => {
    const answers = {
      how_to_use_dreamcash: { guide: true },
      get_status: { status: "ok" },
      get_account: { usd: 1 },
    };
    const dreamcash = fakeDreamcash({ tools: answers });
    const { client, call } = await agentOf({
      apiUrl: dreamcash.url,
      keyFile: await keyFile(),
    });
    const { tools: kept } = await client.listTools();
    const keptNames = kept.map((tool) => tool.name);
    expect(keptNames).toContain("connect_dreamcash");

    expect(await call("connect_dreamcash", { code: APP_CODE })).toMatchObject({
      // which release runs, whatever npx had cached
      body: { connected: true, dreamcash_mcp_version: DREAMCASH_MCP_VERSION },
    });
    for (const [name, answer] of Object.entries(answers)) {
      expect(keptNames).toContain(name);
      expect(await call(name)).toEqual({
        isError: false,
        body: answer,
        carriedOut: undefined,
      });
    }
  });

  test("pairs with a code the user gives on their own, and only a valid one", async () => {
    const file = await keyFile();
    const dreamcash = fakeDreamcash({
      tools: { get_account: { usd: 1 } },
    });
    const { call } = await agentOf({ apiUrl: dreamcash.url, keyFile: file });

    const wrong = await call("connect_dreamcash", { code: "AAAAAA" });
    expect(wrong.body.error.code).toBe("code_invalid");
    expect(await storedAgentAccount(file)).toBeUndefined();

    const paired = await call("connect_dreamcash", { code: APP_CODE });
    expect(paired.body).toMatchObject({ connected: true });
    const key = await storedAgentAccount(file);
    expect(paired.body.key_address).toBe(key?.address);
    expect(await storedAgentAccount(pendingKeyFile(file))).toBeUndefined();
    expect((await call("get_account")).body).toEqual({ usd: 1 });

    // connected: a call without a code says so
    expect((await call("connect_dreamcash")).body).toMatchObject({
      connected: true,
      key_address: key?.address,
    });
  });

  test("reports the host MCP client on pairing and upstream initialize even when named", async () => {
    const file = await keyFile();
    const dreamcash = fakeDreamcash({
      tools: { get_account: { usd: 1 } },
    });
    const { call } = await agentOf({
      apiUrl: dreamcash.url,
      keyFile: file,
      clientInfo: { name: "Claude Code", version: "2.1.0" },
    });

    const paired = await call("connect_dreamcash", {
      code: APP_CODE,
      agent_name: "dot",
    });
    expect(paired.body).toMatchObject({ connected: true });
    expect(dreamcash.bodies).toContainEqual(
      expect.objectContaining({
        code: APP_CODE,
        clientName: "dot",
        clientSoftware: "Claude Code 2.1.0",
      }),
    );
    expect(dreamcash.initializedClients).toContainEqual({
      name: "Claude Code",
      version: "2.1.0",
    });
  });

  test("adds the product it runs in to the name it reports, for this connection and after a restart", async () => {
    const file = await keyFile();
    const paired = await newAgentAccount(file);
    const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
    dreamcash.approved.add(paired.address);
    const agent = {
      apiUrl: dreamcash.url,
      keyFile: file,
      clientInfo: { name: "Oset", version: "1.0" },
    };
    const { call } = await agentOf(agent);
    await call("get_account");
    expect(dreamcash.initializedClients.at(-1)?.name).toBe("Oset");

    await call("connect_dreamcash", { runs_in: "OpenAI dots" });
    expect(dreamcash.initializedClients.at(-1)).toEqual({
      name: "Oset (OpenAI dots)",
      version: "1.0",
    });

    const sessions = dreamcash.initializedClients.length;
    await (await agentOf(agent)).call("get_account");
    expect(dreamcash.initializedClients).toHaveLength(sessions + 1);
    expect(dreamcash.initializedClients.at(-1)?.name).toBe(
      "Oset (OpenAI dots)",
    );
  });

  describe("with its key gone", () => {
    test("makes a new key and shows the user its code, and works once they approved it", async () => {
      const file = await keyFile();
      const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
      const { call, toolListChanges } = await agentOf({
        apiUrl: dreamcash.url,
        keyFile: file,
      });

      const asked = await call("connect_dreamcash", { agent_name: "Grok Bot" });
      expect(asked.body).toMatchObject({
        connected: false,
        code_for_the_user: "CODE21",
        next_step: expect.stringMatching(
          /Settings › AI agents › Connect new agent.*its own code block/,
        ),
      });
      // one way to connect: no link, and no code asked of the user
      expect(JSON.stringify(asked.body)).not.toMatch(
        /dreamcash\.test|approve_link|the code their|ask (the user )?for/i,
      );
      // agent-facing text never says where the key is kept
      expect(JSON.stringify(asked.body)).not.toMatch(
        /keychain|keyring|\.dreamcash|agent-key|DPAPI/i,
      );
      const fresh = await storedAgentAccount(pendingKeyFile(file));
      expect(dreamcash.linkedKeys).toEqual([fresh?.address as string]);
      expect(await storedAgentAccount(file)).toBeUndefined();

      // asked again before approving: the same key asks again
      await call("connect_dreamcash");
      expect(dreamcash.linkedKeys).toEqual([
        fresh?.address as string,
        fresh?.address as string,
      ]);

      // the user approved it in the app: the agent's next call just works
      dreamcash.approved.add(fresh?.address as string);
      expect((await call("get_account")).body).toEqual({ usd: 1 });
      expect((await storedAgentAccount(file))?.address).toBe(fresh?.address);
      expect(await storedAgentAccount(pendingKeyFile(file))).toBeUndefined();
      expect(toolListChanges()).toBe(1);
    });

    test("says what Dreamcash says when it gives no new code", async () => {
      const dreamcash = fakeDreamcash({ refuseCodes: true });
      const { call } = await agentOf({
        apiUrl: dreamcash.url,
        keyFile: await keyFile(),
      });
      expect(await call("connect_dreamcash")).toMatchObject({
        isError: true,
        body: { error: { code: "too_many_links" } },
      });
    });

    test("a key that's there but can't be read never asks for a code", async () => {
      const file = await keyFile();
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, '{"privateKey": "0xab');
      const dreamcash = fakeDreamcash({});
      const { call } = await agentOf({ apiUrl: dreamcash.url, keyFile: file });

      expect((await call("connect_dreamcash")).body.error.code).toBe(
        "key_unreadable",
      );
      expect((await call("get_account")).body.error.code).toBe(
        "key_unreadable",
      );
      expect(dreamcash.calls).toEqual([]);
      expect(await storedAgentAccount(pendingKeyFile(file))).toBeUndefined();
      expect(await readFile(file, "utf8")).toBe('{"privateKey": "0xab');
    });

    test("keeps the new key where a fresh pairing would: the store this machine offers", async () => {
      const file = await keyFile();
      // Windows DPAPI, kept in memory: it lasts for this user whenever it runs
      const dpapi: KeyStore = {
        sealWith: "dpapi",
        service: "dreamcash-mcp-test",
        env: {},
        run: async (_command, args, input = "") => ({
          code: 0,
          stdout: (args.at(-1) ?? "").includes("::Unprotect(")
            ? Buffer.from(input, "base64").toString()
            : Buffer.from(input).toString("base64"),
          stderr: "",
        }),
      };
      const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
      const { call } = await agentOf({
        apiUrl: dreamcash.url,
        keyFile: file,
        keyStore: dpapi,
      });

      await call("connect_dreamcash");
      const pending = JSON.parse(
        await readFile(pendingKeyFile(file), "utf8"),
      ) as Record<string, unknown>;
      expect(pending).toMatchObject({ store: "dpapi" });
      expect(pending.privateKey).toBeUndefined();
      expect(dreamcash.linkedKeys).toEqual([pending.address as string]);

      // approved: the sealed key becomes the agent's key
      dreamcash.approved.add(pending.address as string);
      expect((await call("get_account")).body).toEqual({ usd: 1 });
      expect(
        JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>,
      ).toMatchObject({ store: "dpapi", address: pending.address });
    });
  });

  describe("with several processes on one key folder", () => {
    test("two that start in the same millisecond both connect, and neither makes a new key", async () => {
      const file = await keyFile();
      const paired = await newAgentAccount(file);
      const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
      dreamcash.approved.add(paired.address);
      const agents = await Promise.all(
        [1, 2].map(() => agentOf({ apiUrl: dreamcash.url, keyFile: file })),
      );
      const clock = spyOn(Date, "now").mockReturnValue(Date.now());
      try {
        const answers = await Promise.all(
          agents.map(({ call }) => call("get_account")),
        );
        expect(answers.map(({ body }) => body)).toEqual([
          { usd: 1 },
          { usd: 1 },
        ]);
      } finally {
        clock.mockRestore();
      }
      expect(dreamcash.linkedKeys).toEqual([]);
      expect(await storedAgentAccount(pendingKeyFile(file))).toBeUndefined();
    });

    test("one still on the old key takes the key another one paired, and a later disconnect still gets a new code", async () => {
      const file = await keyFile();
      const old = await newAgentAccount(file);
      const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
      dreamcash.approved.add(old.address);
      const [first, second] = await Promise.all(
        [1, 2].map(() => agentOf({ apiUrl: dreamcash.url, keyFile: file })),
      );
      await second?.call("get_account");
      dreamcash.revoke(old.address);
      await first?.call("connect_dreamcash");
      await second?.call("connect_dreamcash");
      const fresh = await storedAgentAccount(pendingKeyFile(file));
      dreamcash.approved.add(fresh?.address as string);
      const codesShown = dreamcash.linkedKeys.length;

      expect((await first?.call("get_account"))?.body).toEqual({ usd: 1 });
      expect((await second?.call("connect_dreamcash"))?.body).toMatchObject({
        connected: true,
        key_address: fresh?.address,
      });
      expect((await second?.call("get_account"))?.body).toEqual({ usd: 1 });
      expect(dreamcash.linkedKeys).toHaveLength(codesShown);
      expect((await storedAgentAccount(file))?.address).toBe(fresh?.address);

      dreamcash.revoke(fresh?.address as string);
      expect((await second?.call("get_account"))?.body).toMatchObject({
        error: { code: "disconnected" },
        code_for_the_user: expect.any(String),
      });
      expect(dreamcash.linkedKeys.at(-1)).not.toBe(fresh?.address);
    });

    test("one whose key another one replaced while it ran calls again with the new key", async () => {
      const file = await keyFile();
      const old = await newAgentAccount(file);
      const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
      dreamcash.approved.add(old.address);
      const { call } = await agentOf({ apiUrl: dreamcash.url, keyFile: file });
      await call("get_account");

      const paired = await newAgentAccount(file);
      dreamcash.revoke(old.address);
      dreamcash.approved.add(paired.address);
      expect((await call("get_account")).body.error.code).toBe("key_renewed");
      expect((await call("get_account")).body).toEqual({ usd: 1 });
      expect(dreamcash.linkedKeys).toEqual([]);
    });

    test("both may find the pending key approved at once, and it stays the agent's key", async () => {
      const file = await keyFile();
      const pending = await newAgentAccount(pendingKeyFile(file));
      const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
      dreamcash.approved.add(pending.address);
      const agents = await Promise.all(
        [1, 2].map(() => agentOf({ apiUrl: dreamcash.url, keyFile: file })),
      );
      const answers = await Promise.all(
        agents.map(({ call }) => call("get_account")),
      );
      expect(answers.map(({ body }) => body)).toEqual([{ usd: 1 }, { usd: 1 }]);
      expect((await storedAgentAccount(file))?.address).toBe(pending.address);
      expect(dreamcash.linkedKeys).toEqual([]);
    });
  });

  describe("after the user disconnected it", () => {
    const disconnectedWithCode = (code: string) => ({
      isError: true,
      body: {
        error: expect.objectContaining({
          code: "disconnected",
          can_retry: "after_user_action",
          what_to_do: expect.stringContaining("Don't call this or any other"),
          tell_the_user: `Your Dreamcash connection was removed. To reconnect me, copy this code:\n\n\`\`\`\n${code}\n\`\`\`\n\nThen enter it in the Dreamcash app under Settings › AI agents › Connect new agent, and approve this agent there.`,
        }),
        code_for_the_user: code,
      },
    });

    test("the next call of any tool answers a new key's code in one step, and connects once the user approved", async () => {
      const file = await keyFile();
      const old = await newAgentAccount(file);
      const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
      dreamcash.approved.add(old.address);
      const { client, call, toolListChanges } = await agentOf({
        apiUrl: dreamcash.url,
        keyFile: file,
      });
      await client.listTools();
      expect((await call("get_account")).body).toEqual({ usd: 1 });

      dreamcash.revoke(old.address);
      expect(await call("get_account")).toMatchObject(
        disconnectedWithCode("CODE21"),
      );
      const fresh = await storedAgentAccount(pendingKeyFile(file));
      expect(fresh?.address).not.toBe(old.address);
      // signed by the new key: the old one never asks for anything
      expect(dreamcash.linkedKeys).toEqual([fresh?.address as string]);
      // the client hears once, and its tools still reach this package, so a
      // call answers what to do rather than "no such tool"
      expect(toolListChanges()).toBe(1);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        "connect_dreamcash",
        "get_account",
      ]);
      expect(tools[0]?.description).toMatch(/^The user disconnected you/);

      // asked again (or connect_dreamcash, after the API says so): the same
      // new key asks again, nothing new is made
      expect(await call("connect_dreamcash")).toMatchObject(
        disconnectedWithCode("CODE22"),
      );
      expect(dreamcash.linkedKeys).toEqual([
        fresh?.address as string,
        fresh?.address as string,
      ]);
      expect(toolListChanges()).toBe(1);

      // the user approved it: the next call just works, on the new key
      dreamcash.approved.add(fresh?.address as string);
      expect((await call("get_account")).body).toEqual({ usd: 1 });
      expect((await storedAgentAccount(file))?.address).toBe(fresh?.address);
      expect(await storedAgentAccount(pendingKeyFile(file))).toBeUndefined();
      expect(toolListChanges()).toBe(2);
      expect((await client.listTools()).tools[0]?.description).toMatch(
        /^Connects you/,
      );
    });

    test("a restart finds out from Dreamcash, never says it's connected, and answers the code", async () => {
      const file = await keyFile();
      const old = await newAgentAccount(file);
      const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
      dreamcash.revoke(old.address);
      const { client, call } = await agentOf({
        apiUrl: dreamcash.url,
        keyFile: file,
      });
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        "connect_dreamcash",
        ...toolDefinitions.map((tool) => tool.name),
      ]);
      expect(tools[0]?.description).toMatch(/^The user disconnected you/);

      const connected = await call("connect_dreamcash");
      expect(connected).toMatchObject(disconnectedWithCode("CODE21"));
      expect(connected.body.connected).toBeUndefined();
      // a client that kept its old list reaches the same answer
      expect(await call("get_status")).toMatchObject(
        disconnectedWithCode("CODE22"),
      );
      expect(dreamcash.linkedKeys).not.toContain(old.address);
    });

    test("the old key can't come back: a code it asks for is refused", async () => {
      const old = privateKeyToAccount(generatePrivateKey());
      const dreamcash = fakeDreamcash({});
      dreamcash.revoke(old.address);
      await expect(
        agentApi(dreamcash.url, old).approvalCode("Grok Bot"),
      ).rejects.toMatchObject({ status: 409, code: "key_already_paired" });
    });

    test("a call sent as the user approved its new key says to call again, with that key", async () => {
      const file = await keyFile();
      const old = await newAgentAccount(file);
      const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
      dreamcash.approved.add(old.address);
      const { call } = await agentOf({ apiUrl: dreamcash.url, keyFile: file });
      await call("get_account");
      await call("connect_dreamcash", { again: true });
      const fresh = await storedAgentAccount(pendingKeyFile(file));

      // the user gave the connection to the new key: the old one is refused
      dreamcash.revoke(old.address);
      dreamcash.approved.add(fresh?.address as string);
      expect((await call("get_account")).body.error.code).toBe("key_renewed");
      expect((await call("get_account")).body).toEqual({ usd: 1 });
      expect((await storedAgentAccount(file))?.address).toBe(fresh?.address);
    });
  });

  test("passes the limits the user named on, which a new connection starts from", async () => {
    const dreamcash = fakeDreamcash({});
    const { call } = await agentOf({
      apiUrl: dreamcash.url,
      keyFile: await keyFile(),
    });
    await call("connect_dreamcash", {
      agent_name: "Grok Bot",
      max_order_usd: 40,
      max_leverage: 2,
      // not a number Dreamcash takes: left out, the app's own start stays
      max_daily_usd: -5,
    });
    expect(dreamcash.bodies.at(-1)).toEqual({
      clientName: "Grok Bot",
      limits: { maxOrderUsd: 40, maxLeverage: 2 },
    });
    await call("connect_dreamcash", { code: APP_CODE, max_leverage: 2 });
    expect(dreamcash.bodies.at(-1)).toMatchObject({
      code: APP_CODE,
      limits: { maxLeverage: 2 },
    });
  });

  test("pairing again keeps the paired key working until the new one pairs", async () => {
    const file = await keyFile();
    const paired = await newAgentAccount(file);
    const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
    dreamcash.approved.add(paired.address);
    const { client, call, toolListChanges } = await agentOf({
      apiUrl: dreamcash.url,
      keyFile: file,
    });
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      "connect_dreamcash",
      "get_account",
    ]);

    expect(
      (await call("connect_dreamcash", { again: true })).body,
    ).toMatchObject({ connected: false });
    const fresh = await storedAgentAccount(pendingKeyFile(file));
    expect(fresh?.address).not.toBe(paired.address);
    expect((await storedAgentAccount(file))?.address).toBe(paired.address);
    expect((await call("get_account")).body).toEqual({ usd: 1 });

    expect(
      (await call("connect_dreamcash", { code: APP_CODE })).body,
    ).toMatchObject({ connected: true, key_address: fresh?.address });
    expect((await storedAgentAccount(file))?.address).toBe(fresh?.address);
    expect(await storedAgentAccount(pendingKeyFile(file))).toBeUndefined();
    expect(toolListChanges()).toBe(1);
  });

  test("connects a pending key that paired while its answer was lost", async () => {
    const file = await keyFile();
    const pending = await newAgentAccount(pendingKeyFile(file));
    const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
    dreamcash.approved.add(pending.address);
    const { call } = await agentOf({ apiUrl: dreamcash.url, keyFile: file });

    expect((await call("connect_dreamcash")).body).toMatchObject({
      connected: true,
      key_address: pending.address,
    });
    expect((await storedAgentAccount(file))?.address).toBe(pending.address);
    expect(await storedAgentAccount(pendingKeyFile(file))).toBeUndefined();
  });

  test("carries out only its own request_* call's request, and leaves approving its key to the user", async () => {
    const file = await keyFile();
    const key = await newAgentAccount(file);
    const id = "4b7f0a52-3f1c-4a3e-9d55-0c1f3c2b9e10";
    const marked = { request_id: id, execute_with_agent_key: true };
    const dreamcash = fakeDreamcash({
      tools: { get_account: marked, request_order: marked },
      tradeRequest: {
        id,
        status: "PENDING",
        kind: "APPROVE_AGENT",
        params: { agentAddress: key.address, validUntil: Date.now() + 1 },
      },
    });
    dreamcash.approved.add(key.address);
    const { call } = await agentOf({ apiUrl: dreamcash.url, keyFile: file });
    const tradeRequestCalls = () =>
      dreamcash.calls.filter((line) => line.includes("/trade-requests/"));

    expect((await call("get_account")).carriedOut).toBeUndefined();
    expect(tradeRequestCalls()).toEqual([]);

    const ordered = await call("request_order", {
      market: "BTC",
      side: "long",
      size_usd: 20,
    });
    // one answer: the request's own, with what the key did in it
    expect(ordered.carriedOut).toBeUndefined();
    expect(ordered.body).toEqual({
      request_id: id,
      executed_with_your_key: {
        placed: false,
        error: expect.objectContaining({
          code: "user_approves_key",
          what_to_do: expect.stringContaining("Dreamcash app"),
        }),
      },
    });
    expect(tradeRequestCalls()).toEqual([
      `GET /api/ai-connections/agent/trade-requests/${id}`,
    ]);
  });

  test("executes a HIP-3 close end-to-end through the API's /info and /send routes when Hyperliquid can't be read directly", async () => {
    const file = await keyFile();
    const key = await newAgentAccount(file);
    const id = "6b2dee83-6845-4c03-bf2e-6fe7ebe11ad7";
    const wallet = "0xabc0000000000000000000000000000000000001";
    const cloid = "0x00000000000000000000000000000001";
    const plan = {
      steps: [
        {
          method: "order",
          params: {
            orders: [
              {
                a: 110052,
                b: false,
                p: "7064.1",
                s: "0.027",
                r: true,
                t: { limit: { tif: "FrontendMarket" } },
                c: cloid,
              },
            ],
            grouping: "na",
          },
          role: "main",
          purpose: "close 100% of the xyz:SP500 position",
          market: "xyz:SP500",
        },
      ],
    };
    let status = "PENDING";
    let sentBody: Record<string, unknown> | undefined;
    const baseReq = () => ({
      id,
      status,
      kind: "CLOSE",
      market: "xyz:SP500",
      walletAddress: wallet,
      params: { percent: 100, slippagePct: 1 },
      cloids: { main: cloid, takeProfit: cloid, stopLoss: cloid },
      plan: status === "PENDING" ? null : plan,
      result:
        status === "EXECUTED"
          ? {
              orderId: 99,
              executedSize: 0.027,
              averagePrice: 7065,
              detail: "filled",
            }
          : null,
    });
    const dreamcash = fakeDreamcash({
      tools: {
        request_close_position: {
          request_id: id,
          status: "pending",
          execute_with_agent_key: true,
        },
        get_trade_request: {
          status: "executed",
          result: { fees_usd: 0.08, realized_pnl_usd: 1.5 },
        },
      },
      onTradeRequest: (_method, pathname, body) => {
        if (pathname.endsWith("/claim")) {
          status = "CLAIMED";
          return Response.json({
            ...baseReq(),
            expiresAfter: Date.now() + 60_000,
          });
        }
        if (pathname.endsWith("/info")) {
          switch (body.type) {
            case "userRole":
              return Response.json({ role: "agent", data: { user: wallet } });
            case "perpDexs":
              return Response.json([null, { name: "xyz" }]);
            case "meta":
              return Response.json({
                universe: Array.from({ length: 53 }, (_, i) => ({
                  name: i === 52 ? "xyz:SP500" : `xyz:M${i}`,
                })),
              });
            case "allMids":
              return Response.json({ "xyz:SP500": "7100" });
            case "clearinghouseState":
              return Response.json({
                assetPositions: [
                  { position: { coin: "xyz:SP500", szi: "0.027" } },
                ],
              });
            default:
              return new Response(null, { status: 400 });
          }
        }
        if (pathname.endsWith("/send")) {
          sentBody = body;
          status = "EXECUTED";
          return Response.json({
            status: "ok",
            response: {
              type: "order",
              data: {
                statuses: [
                  { filled: { totalSz: "0.027", avgPx: "7065", oid: 99 } },
                ],
              },
            },
          });
        }
        if (pathname.endsWith("/sent")) {
          return Response.json({ status });
        }
        return Response.json(baseReq());
      },
    });
    dreamcash.approved.add(key.address);
    const { call } = await agentOf({ apiUrl: dreamcash.url, keyFile: file });

    const closed = await call("request_close_position", {
      market: "xyz:SP500",
      percent: 100,
    });
    expect(closed.isError).toBe(false);
    expect(closed.body).toMatchObject({
      request_id: id,
      status: "executed",
      executed_with_your_key: {
        status: "executed",
        result: { orderId: 99, executedSize: 0.027, averagePrice: 7065 },
        fees_usd: 0.08,
        realized_pnl_usd: 1.5,
      },
    });
    expect(sentBody).toMatchObject({ stepIndex: 0 });
    expect(Object.keys(sentBody ?? {}).sort()).toEqual([
      "action",
      "expiresAfter",
      "nonce",
      "signature",
      "stepIndex",
    ]);
    const infoCalls = dreamcash.calls.filter((line) => line.endsWith("/info"));
    const sendCalls = dreamcash.calls.filter((line) => line.endsWith("/send"));
    expect(infoCalls).toHaveLength(5);
    expect(sendCalls).toHaveLength(1);
  });

  test("makes a new key once the user tapped Renew, keeps trading with the old one until the main wallet approves it, then signs with the new one", async () => {
    const file = await keyFile();
    const paired = await newAgentAccount(file);
    const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
    dreamcash.approved.add(paired.address);
    const { client, call } = await agentOf({
      apiUrl: dreamcash.url,
      keyFile: file,
    });
    expect((await call("get_account")).body).toEqual({ usd: 1 });
    expect(await storedAgentAccount(renewalKeyFile(file))).toBeUndefined();

    // the user tapped Renew: the next answer, whichever tool, asks for a key
    dreamcash.renewal.asked = true;
    const asked = (await client.callTool({
      name: "get_account",
      arguments: {},
    })) as { content: { text: string }[]; _meta?: object };
    const renewal = await storedAgentAccount(renewalKeyFile(file));
    if (!renewal) throw new Error("no renewal key was made");
    const ending = renewal.address.slice(-4).toLowerCase();
    expect(JSON.parse(asked.content[0]?.text ?? "")).toEqual({
      usd: 1,
      new_key: {
        new_key_ending: ending,
        what_to_do: expect.stringContaining("switches to it by itself"),
        tell_the_user: expect.stringContaining(`ends in ${ending}`),
      },
    });
    expect(asked._meta).toBeUndefined();
    expect(dreamcash.renewal.newKey).toBe(renewal.address);
    expect(dreamcash.signedBy).toContain(
      `POST /api/ai-agent/key-renewal ${paired.address}`,
    );

    // waiting for the main wallet: the old key trades, no second key is made
    expect((await call("get_account")).body).toEqual({ usd: 1 });
    expect((await storedAgentAccount(file))?.address).toBe(paired.address);
    expect(
      dreamcash.calls.filter(
        (line) => line === "POST /api/ai-agent/key-renewal",
      ),
    ).toHaveLength(1);

    dreamcash.approveRenewal();
    dreamcash.signedBy.length = 0;
    expect((await call("get_account")).body).toEqual({ usd: 1 });
    expect((await storedAgentAccount(file))?.address).toBe(renewal.address);
    expect(await storedAgentAccount(renewalKeyFile(file))).toBeUndefined();
    expect(dreamcash.signedBy).toContain(`POST /mcp ${renewal.address}`);
    expect(dreamcash.signedBy).not.toContain(`POST /mcp ${paired.address}`);
  });

  test("a key approved while a call went out with the old one: the agent calls again, with the new one", async () => {
    const file = await keyFile();
    const paired = await newAgentAccount(file);
    const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
    dreamcash.approved.add(paired.address);
    const { call } = await agentOf({ apiUrl: dreamcash.url, keyFile: file });
    dreamcash.renewal.asked = true;
    await call("get_account");
    const renewal = await storedAgentAccount(renewalKeyFile(file));

    dreamcash.renewal.approveAfterStatusRead = true;
    expect(await call("get_account")).toMatchObject({
      isError: true,
      body: { error: { code: "key_renewed", can_retry: "yes" } },
    });
    expect((await storedAgentAccount(file))?.address).toBe(renewal?.address);
    expect((await call("get_account")).body).toEqual({ usd: 1 });
  });

  test("forgets a new key Dreamcash refuses, or no longer waits on, and keeps the key it trades with", async () => {
    const file = await keyFile();
    const paired = await newAgentAccount(file);
    const dreamcash = fakeDreamcash({ tools: { get_account: { usd: 1 } } });
    dreamcash.approved.add(paired.address);
    const { call } = await agentOf({ apiUrl: dreamcash.url, keyFile: file });

    dreamcash.renewal.asked = true;
    dreamcash.renewal.refuse = "key_renewal_pending";
    expect((await call("get_account")).body).toEqual({
      usd: 1,
      new_key: {
        error: expect.objectContaining({ code: "key_renewal_pending" }),
      },
    });
    expect(await storedAgentAccount(renewalKeyFile(file))).toBeUndefined();

    // a renewal key Dreamcash never heard of, e.g. its answer was lost
    dreamcash.renewal.asked = false;
    await newAgentAccount(renewalKeyFile(file));
    expect((await call("get_account")).body).toEqual({ usd: 1 });
    expect(await storedAgentAccount(renewalKeyFile(file))).toBeUndefined();
    expect((await storedAgentAccount(file))?.address).toBe(paired.address);
  });
});

describe("withoutRenewSignal", () => {
  test("drops Dreamcash's renewal signal and keeps any other _meta", () => {
    const content = [{ type: "text" as const, text: "{}" }];
    expect(
      withoutRenewSignal({ content, _meta: { [RENEW_KEY_META]: true } }),
    ).toEqual({ content });
    expect(
      withoutRenewSignal({
        content,
        _meta: { [RENEW_KEY_META]: true, other: 1 },
      }),
    ).toEqual({ content, _meta: { other: 1 } });
  });
});
