# Dreamcash MCP

Let your AI work with your [Dreamcash](https://dreamcash.xyz) account.
Dreamcash is a trading app on Hyperliquid; its MCP lets an AI app or agent
(Claude, ChatGPT, Grok, Gemini, Claude Code, Codex, Hermes, OpenClaw, Cursor)
read your account and markets, and trade: **each trade approved by you in
the Dreamcash app, or, if you let it, on its own within limits you set.**

## Start with the connector

Add the Dreamcash connector to your AI app, as a custom connector (a remote
MCP server):

```text
https://api.dreamcash.xyz/mcp
```

Its sign-in page shows a 6-character code. In the Dreamcash app, open
**Settings › AI agents › Connect new agent**, enter the code and approve your
AI there; the page then finishes by itself. Your AI can read your account and
markets and ask for trades, each one approved by you in the app until you
allow more there. You need a Dreamcash account, made in the Dreamcash app for
[iPhone](https://apps.apple.com/app/id6748916424) or
[Android](https://play.google.com/store/apps/details?id=xyz.dreamcash.app).

## Trading on its own

This package is how an agent trades on its own. You add it next to the
connector, never in its place: the connector keeps working, and the package
is a second, separate connection you create on purpose.

If your agent can run commands on a computer of its own (Grok Bot, OpenAI's
Dot, Claude Code, Codex, Hermes, OpenClaw), ask it to trade on its own:

1. The agent starts this package (`npx -y @dreamcash-org/mcp@latest`) and
   shows you a 6-character code.
2. In the Dreamcash app, open **Settings › AI agents › Connect new agent**,
   enter the code and approve the agent.
3. In the app, set its limits (max leverage, max size per trade, max size per
   day) and choose **Agent skips approvals**; your main wallet approves the
   agent's key for the days you pick.

Until you do, each trade still waits for you. You can turn it off, or
disconnect the agent, any time from its page.

## What your agent can do

- **Read**: balances, positions, open orders, trade and order history, PnL,
  funding and transfers, XP and rewards, vaults, and Hyperliquid's markets
  (perps, HIP-3 markets, spot, prediction markets) with prices and charts.
- **Ask for trades**: open, close and resize positions, limit and market
  orders, cancel or change orders, take profit and stop loss, leverage and
  margin, spot and prediction orders, vault deposits and withdrawals, moving
  USDC between spot and perps, and withdrawing to one of your own wallets.
  Each request sends a push to the Dreamcash app, where you review exactly
  what will be signed and approve or refuse it. Requests you don't answer
  expire after 15 minutes. Trades pay Hyperliquid's fees only: Dreamcash
  charges no fee on them.
- **Trade on its own**, if you turn it on in the app: your main wallet
  approves the agent's key on Hyperliquid once, for the days you pick (up to
  180), and its orders, position changes and HLP moves on your main wallet go
  through without asking you, within your limits per order, on leverage and
  per day. Withdrawals and transfers always wait for you.

Try asking it:

- "How did my positions do this week?"
- "Buy $50 of HYPE at 3x with a stop loss 5% below."
- "Close everything I have open on BTC."

## Adding the package yourself

For an agent that doesn't use the connector, or to set it up by hand. You
need Node.js 20 or newer.

Add a local (stdio) MCP server that runs:

```sh
npx -y @dreamcash-org/mcp@latest
```

**Claude Code**

```sh
claude mcp add dreamcash -- npx -y @dreamcash-org/mcp@latest
```

**Claude Desktop, Cursor and other clients configured with JSON**

```json
{
  "mcpServers": {
    "dreamcash": {
      "command": "npx",
      "args": ["-y", "@dreamcash-org/mcp@latest"]
    }
  }
}
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.dreamcash]
command = "npx"
args = ["-y", "@dreamcash-org/mcp@latest"]
```

**Gemini for Mac**: Customize › Connectors › Add custom app › Local MCP, with
the command `npx -y @dreamcash-org/mcp@latest`.

**Agents that set up their own tools** (Grok Bot, Hermes, OpenClaw): with
the connector added, they do it themselves when you ask them to trade on
their own. Without it, ask the agent to add a local MCP server that runs
`npx -y @dreamcash-org/mcp@latest`.

Desktop apps often start servers without your terminal's `PATH`: if `npx`
isn't found, use its full path, which `which npx` prints in your terminal
(e.g. `/opt/homebrew/bin/npx`).

## Connect the package to your account

Trading on its own above is the usual way. To connect the package by hand:

1. Ask your agent to connect to Dreamcash. It shows you a 6-character code,
   valid for 10 minutes.
2. In the Dreamcash app, open **Settings › AI agents › Connect new agent**,
   enter the code and approve the agent. The app lists it under AI agents.
3. Tell the agent you approved it, and it's connected.
4. To let it trade on its own, choose **Agent skips approvals** for it and
   approve its key with your main wallet, as above.

The code names only this agent's new key. It works once, and nothing is
connected until you approve it in the app. Approving lets the agent read your
account and ask for trades; every trade waits for your approval until you
allow more in the app.

### When the key is lost

If the machine loses the agent's key (a wiped or reset computer, a deleted
key file), the agent makes a new key and shows you a new code, as above. In
the app, pick **Replace** and the connection the agent had: the
new key takes over its settings, limits and history, and the lost key stops
working at Dreamcash at once. If that agent traded on its own, the app also
asks your main wallet to approve the new key on Hyperliquid, which removes
the lost key there in the same signature. A key that is still there but can't
be read (a locked keychain, another user) is not lost: the agent says how to
make it readable, and shows no code.

### When its key runs out

A key trades on its own for the days picked when it was approved. Three days
before it runs out, the app sends a push and the agent's page shows
**Renew**, and the agent's status says so too. Renewing picks how long the
next key lasts (the last length by default) and never approves the old key
again: on its next call, the package makes a new key on the agent's machine,
kept where the old one is, and the main wallet's approval of it waits on the
agent's page, in the same place and with the same limits. The page shows the
new key's last 4 characters, and the agent says the same 4. Once approved,
the package signs with the new key, and the old one stops working at
Dreamcash. After a key runs out, the agent asks for each trade until it is
renewed the same way. Renewing needs version 0.3.13 or later of this package.

### When you disconnected it

Once you disconnect the agent in the app, its next call to Dreamcash finds
out: it makes a new key and shows you, in that same answer, a new code.
Enter it in the app to connect the agent again; the old key never comes back.
Until then the agent can't trade on its own, and every Dreamcash call answers
the same code rather than an error to retry.

## Safety

- **Dreamcash holds no key that can trade for you.** Everything you approve is
  signed in the Dreamcash app, which shows exactly what you sign. Read it
  before you approve: an agent can be wrong, or be misled by what it reads.
- **The agent's key stays on its machine.** When it connects, this server
  makes a key and keeps it in your system's password store: the login
  keychain on macOS, encrypted with your Windows login (DPAPI) on Windows, the
  keyring (`secret-tool`) on a Linux desktop. It uses a store only when that
  store will open again on later starts without asking you: on macOS and Linux
  that means the agent runs in your logged-in desktop session, not over SSH,
  as a background service or under another home folder. Everywhere else
  (servers, containers, cloud computers, a Raspberry Pi service), or when
  `DREAMCASH_AGENT_KEY_FILE` is set, the key goes in a file readable only by
  your user. Either way `~/.dreamcash/agent-key.json` says where the key is. A
  key file saved by an earlier version stays as it is and keeps working; only
  keys made from 0.3.5 on go to the store. The folder gets a `.gitignore`, so
  git never commits it. Dreamcash never sees the key. Every call the agent
  makes is signed with it, so whoever holds it can read your account and ask
  for trades as this agent.
- **Older versions on the same machine** (e.g. another agent that `npx` still
  runs at 0.3.4) can't read a key kept in the password store: they answer
  `key_unreadable` and change nothing. Update them with
  `npx -y @dreamcash-org/mcp@latest`.
- **What the password store protects against.** Accidental and untargeted
  reads: a backup or dotfile sync, an agent reading through its home folder,
  a sweep for secret files. It does **not** stop a program running as your
  user that is deliberately told to fetch the key: this server reads it
  without asking you, and anything running as you can do the same. Don't let
  untrusted agents or code run as the user that holds the key.
- **If you let it trade on its own**, that key becomes an API wallet of your
  main account on Hyperliquid until it expires. Whoever holds the key can
  then trade any market there directly, and deposit into HLP (deposits stay
  locked for 4 days), outside Dreamcash and its limits: your limits bind only
  the trades the agent asks Dreamcash for. It can't withdraw or send your
  funds. So keep the key as safe as the money on your main wallet, and pick a
  short key life. Before it signs a trade, this server checks that it is the
  one the agent asked for, on your main wallet, at prices within 10% of
  Hyperliquid's live price. For that check it reads `api.hyperliquid.xyz`
  directly, sending your wallet's and the agent key's addresses; when that
  host can't be reached, it reads through the Dreamcash API instead.
- **Enter only a code your own agent or its sign-in page just showed you.**
  Anyone can get a code for their own agent and send it to you: approving it
  would connect their agent to your account. The app shows the agent's name
  before you approve, and tells you each time an AI connects.
- **An agent your connector set up says so in the app** ("set up by your
  Grok connection"). The code the connector hands it pairs once, within 10
  minutes, and gives the package no more than the connector has: it asks
  you for each trade. Approve trading on its own only for an agent you asked
  to trade on its own.
- **What the agent sees**: the balances, positions and history of every
  wallet in your Dreamcash account.
- **To disconnect** it, swipe it away in AI agents: the app also revokes
  its key on Hyperliquid when it trades on its own. Deleting `agent-key.json`
  disconnects this machine too (connecting again then starts with a
  new code). Pairing again makes a new key, recorded in
  `agent-key.json.pending`; the key before it keeps working until the new one
  pairs.

## Troubleshooting

| What the agent reports | What to do |
| --- | --- |
| `dreamcash_unreachable` | Check the machine is online, then ask the agent to try again. |
| `disconnected` | You disconnected the agent (or removed its connection): enter the code it shows in the app, under Settings › AI agents › Connect new agent. |
| `npx` not found | Use its full path (`which npx` prints it), as above. |
| `key_not_saved`, `key_unreadable` | Make the key file readable and writable by the user the agent runs as, or set `DREAMCASH_AGENT_KEY_FILE` to a file that is, then restart the agent. When the key is in the macOS keychain or a Linux keyring, `tell_the_user` says how to open it: usually start the agent from your logged-in desktop session (the store is locked over SSH and before you log in), or on macOS unlock the keychain first (`security unlock-keychain`). Never pair again to get past `key_unreadable`: the key you approved is still there. An app that runs servers in a sandbox (e.g. Gemini for Mac) may allow writes only to some folders: put the key file in one of them. Deleting a paired key file disconnects this machine. |
| The agent can't find the Dreamcash tools (`Tool ... was not found`), or can't trade on its own | Tell the agent to remove the Dreamcash MCP server and add it again with `npx -y @dreamcash-org/mcp@latest`, then restart the agent. Some clients keep an old tool list, or run an old version npx has cached. Trading on its own works only through this server, not through Dreamcash's hosted connector. |
| `code_invalid` | The code the agent was given expired or was used: ask it to connect again, and enter the new code it shows in the app. |
| `update_required` | Run the server as `npx -y @dreamcash-org/mcp@latest` once (npx may keep using a version it already downloaded), then restart the agent. |

## Settings

| Variable | Default |
| --- | --- |
| `DREAMCASH_AGENT_KEY_FILE` | `~/.dreamcash/agent-key.json`, pointing at the system password store where there is one. Setting it keeps the key in that file. |
| `DREAMCASH_API_URL` | `https://api.dreamcash.xyz` (https only; plain http only for `localhost`) |

## License

MIT. The published file bundles open-source packages; their licenses are in
`dist/THIRD_PARTY_LICENSES.md`.
