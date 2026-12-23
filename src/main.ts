#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { HttpTransport } from "@nktkas/hyperliquid";
import { checkedApiUrl } from "./agentApi";
import { defaultKeyFile, systemKeyStore } from "./agentKey";
import { createDreamcashServer } from "./dreamcashServer";

const server = createDreamcashServer({
  apiUrl: checkedApiUrl(
    process.env.DREAMCASH_API_URL ?? "https://api.dreamcash.xyz",
  ),
  keyFile: defaultKeyFile(),
  keyStore: systemKeyStore(),
  hyperliquidReads: new HttpTransport(),
});
await server.connect(new StdioServerTransport());
