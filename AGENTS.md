# @dreamcash-org/mcp

The Dreamcash MCP server an AI agent runs on its user's machine to trade on
its own. Users start from the hosted connector URL
(`https://api.dreamcash.xyz/mcp`), and the README leads with it. The server
connects to the user's Dreamcash account by a code it shows, which the user
types in their Dreamcash app to approve the agent's key there. It also takes
a code: one their hosted connection hands the agent
(`set_up_trading_on_your_own`), or one an older app shows. It keeps the
agent's own key, signs every call to Dreamcash's API with it, and carries out
trade requests with that key after checking each plan against what the
agent's own call asked for (`src/agentSafety.ts`). Pre-sign Hyperliquid `/info`
reads (deduplicated and parallelized into at most two round trips) go to
Hyperliquid itself first, sharing one 2.5 s deadline per request; after a
failed or late direct read, the request's other direct reads are aborted and
its reads go through the Dreamcash API's
`/api/ai-connections/agent/trade-requests/:id/info` relay, which the check
then trusts, and the process reads only through the relay for 5 minutes. A
check with under 6 s left reads only through the relay. No relayed answer is
kept beyond its check. Locally-signed L1 `/exchange` actions always go through its `/send`
relay route (`src/agentRelayTransport.ts`) under a bounded tool-call time budget that
reports `not-sent` if time runs out before signing; the private key never leaves
the agent's machine.

## Commands

```bash
bun install
bun run typecheck
bun run test
bun run build    # dist/dreamcash-mcp.js, one file, with dist/THIRD_PARTY_LICENSES.md
```

Pull requests also run `.github/workflows/stores.yml`: `scripts/store-check.ts`
puts throwaway keys in the real password store of macOS (a keychain the job
makes), Windows (DPAPI) and Linux (secret-tool in a D-Bus session), checks
the cases that must fall back to the file, and runs 0.3.4 against a key kept
there. It exists only here: the monorepo keeps no macOS CI.

## Its tool list

The server lists every tool from its first `tools/list`, before pairing:
some clients (Grok Bot's) keep that first list and ignore
`tools/list_changed`. Until it reads Dreamcash's own list, it lists
`src/toolDefinitions.json`, what Dreamcash serves a newly paired agent. The
file is written in the monorepo, whose API tests fail when it differs in
anything from what the API serves, descriptions included: a client that keeps
the first list keeps those descriptions until the next release. Copy it here
unchanged.

## Releasing

Raise `version` in `package.json` and merge to main, then Actions →
**Publish to npm** → Run workflow. It type-checks, tests and builds main,
publishes it as the package's npm trusted publisher and tags it `v<version>`.

## Two copies: change both

This package's source also lives in Dreamcash's private monorepo, at
`packages/dreamcash-mcp`, where the API and the app use the same trade code.
A change made here goes there too, and one made there comes here. The copies
stay identical apart from import paths; files under `src/shared/` start with
a line saying they are kept in two places.

| Here | In the monorepo |
| --- | --- |
| `src/*.ts` | `packages/dreamcash-mcp/src/` (it also keeps `agentFlow.hl.test.ts`, the testnet run of the whole flow against the API's planner) |
| `src/toolDefinitions.json` | `packages/dreamcash-mcp/src/toolDefinitions.json`, written there from the API's own tool list |
| `src/shared/tradeRequest.ts` | `packages/utils/src/tradeRequest.ts` (the app signs plans with it too) |
| `src/shared/planTypes.ts` | `packages/hyperliquid-orders/src/planTypes.ts` (the API's planner builds these plans) |
| `src/shared/coinId.ts` | `packages/hyperliquid-orders/src/hip4/coinId.ts` |
| `src/shared/orderOutcome.ts` | `packages/hyperliquid/src/utils/orderOutcome.ts` |
| `src/shared/aiAgent.ts`, `assetIndex.ts`, `nonceRefusal.ts` | `packages/constants/src/hyperliquid/` |
| `src/shared/appStores.ts`, `vault.ts` | `packages/constants/src/` |
| `src/shared/types.ts` | `Cloid` in `packages/hyperliquid/src/types.ts` |

The API checks what these files describe: the signed-request format, the
shape of a plan, which calls a key may sign. A change only one side gets
can make the key refuse every trade, or sign a plan it shouldn't. Only this
repository's `version` is raised, in the release PR; the monorepo's copy is
not kept in step.
