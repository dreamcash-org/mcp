// Kept in two places, the Dreamcash monorepo and dreamcash-org/mcp, the same apart from import paths: change both (their AGENTS.md maps the copies).
/**
 * The named API wallet the first AI trading on its own holds. Hyperliquid
 * gives an account 3 named API wallets and other apps may hold some ("Dreamcash
 * web", "Dreamcash (<env>)", anyone's); approving a key under a name an agent
 * already has replaces that agent.
 */
export const AI_AGENT_NAME = "Dreamcash AI";

/** The named API wallets AIs trade on their own under, one AI apiece */
export const AI_AGENT_SLOTS = [1, 2] as const;
export type AiAgentSlot = (typeof AI_AGENT_SLOTS)[number];

/** Hyperliquid's own limit on named API wallets per account */
export const HL_NAMED_AGENTS_PER_ACCOUNT = 3;

export const isAiAgentSlot = (slot: unknown): slot is AiAgentSlot =>
  AI_AGENT_SLOTS.includes(slot as AiAgentSlot);

// Slot 1 keeps the name every AI key was approved under before there were
// two, so those approvals hold slot 1 as they are.
export const aiAgentName = (slot: AiAgentSlot) =>
  slot === 1 ? AI_AGENT_NAME : `${AI_AGENT_NAME} ${slot}`;

/**
 * The slot a key approval's params name: unset on one asked for before there
 * were two, which holds slot 1; undefined for anything else
 */
export const approvalSlotOf = (slot: number | undefined) =>
  slot === undefined ? 1 : isAiAgentSlot(slot) ? slot : undefined;

const VALID_UNTIL_SUFFIX = / valid_until \d+$/;

/** The AI slot a named API wallet holds, from its name with or without its expiry */
export const aiAgentSlotNamed = (name: string): AiAgentSlot | undefined => {
  const base = name.replace(VALID_UNTIL_SUFFIX, "");
  return AI_AGENT_SLOTS.find((slot) => aiAgentName(slot) === base);
};

/** Whether an API wallet has a name: an account's one unnamed wallet lists with none */
export const isNamedAgent = (name: string) =>
  name.replace(VALID_UNTIL_SUFFIX, "").trim() !== "";

/**
 * How an AI connected to Dreamcash replies, in every instruction it reads:
 * the API's MCP instructions, the Dreamcash MCP package's and the guide.
 */
export const AI_REPLY_STYLE =
  "How to reply: lead with the answer in a line or two, in the user's own words, and add detail only when asked. No tables or extra sections for a simple question. Never show tool or field names, and skip exchange mechanics the user didn't ask about. Say once in a chat, not in each reply, that what you suggest is your own analysis, not advice from Dreamcash. A liquidation price over 90% away means the position practically can't be liquidated: say that, not the number.";

/** The longest name a paired AI client may show the user on the pairing page */
export const AI_CLIENT_NAME_MAX_LENGTH = 60;

/**
 * Whether an AI connection's own key may trade without asking: the switch
 * for all of it. Off, every trade an AI asks for waits for the user to
 * confirm it, and no connection can choose otherwise.
 */
export const AUTONOMOUS_TRADING_ENABLED: boolean = true;

/** How long an approved AI key trades unless the user picks otherwise */
export const AI_AGENT_KEY_VALID_DAYS = 30;

/** The longest Hyperliquid lets an API wallet live */
export const AI_AGENT_KEY_MAX_DAYS = 180;

/** How close to its expiry an AI's key is offered renewal, and its user warned */
export const AI_AGENT_KEY_RENEW_WITHIN_DAYS = 3;

/**
 * The last 4 characters of a key's address, lowercase: what the app and the
 * agent both show of a new key, so the user can tell it's the same one
 */
export const keyAddressEnding = (address: string) =>
  address.slice(-4).toLowerCase();

/**
 * The `_meta` field a tool answer to the Dreamcash MCP package carries once
 * the user tapped Renew for its key: the package then makes a new key and
 * asks for its approval
 */
export const RENEW_KEY_META = "xyz.dreamcash/renew_key";

/** How long a trade request waits for the user or the agent's key */
export const TRADE_REQUEST_TTL_MS = 15 * 60 * 1000;

/** How old a reviewed plan may be when the user confirms it */
export const REVIEWED_PLAN_MAX_AGE_MS = 30_000;

export const TRADE_REQUEST_STATUSES = [
  "PENDING",
  "CLAIMED",
  "EXECUTED",
  "FAILED",
  "UNKNOWN",
  "DECLINED",
  "EXPIRED",
] as const;
export type TradeRequestStatus = (typeof TRADE_REQUEST_STATUSES)[number];

/** HL's agentName with the key's expiry, as approveAgent takes it */
export const aiAgentNameUntil = (slot: AiAgentSlot, validUntilMs: number) =>
  `${aiAgentName(slot)} valid_until ${validUntilMs}`;

/** How far an agent-signed API call's timestamp may be from the server's clock */
export const AI_AGENT_REQUEST_MAX_SKEW_MS = 60_000;

export const AI_AGENT_SIGNATURE_HEADER = "x-dreamcash-agent-signature";
export const AI_AGENT_TIMESTAMP_HEADER = "x-dreamcash-agent-timestamp";

/**
 * What an AI client's key signs (EIP-191) to call the API: one method, path,
 * moment and body (sha256 hex of its exact bytes, of "" without one).
 */
export const aiAgentRequestMessage = ({
  method,
  path,
  timestampMs,
  bodySha256,
}: {
  method: string;
  path: string;
  timestampMs: number;
  bodySha256: string;
}) =>
  `Dreamcash agent ${method.toUpperCase()} ${path} ${timestampMs} ${bodySha256}`;

/** The Dreamcash MCP package's version, on every call it signs */
export const DREAMCASH_MCP_VERSION_HEADER = "x-dreamcash-mcp-version";
