// Kept in two places, the Dreamcash monorepo and dreamcash-org/mcp, the same apart from import paths: change both (their AGENTS.md maps the copies).
/**
 * Hyperliquid refused a request for its nonce, which proves nothing about the
 * trade: the network layer can send a request again when its connection drops,
 * and the refusal of the second copy hides that the first one landed. HL
 * documents no text for it, so any refusal naming the nonce counts.
 */
export const isNonceRefusal = (refusal: string): boolean =>
  /nonce/i.test(refusal);
