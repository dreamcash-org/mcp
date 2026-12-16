// Runs the real OS password stores with throwaway keys (CI only; see
// .github/workflows/stores.yml). Prints addresses, never a key.
//   seal <store|file>  a new key lands there; read back, by a second process,
//                      pending + adopt, renewal + adopt or forget, delete; with a store, 0.3.4 meets it
//   keep <file>        a sealed key left at <file> for a later step
//   refuse <file>      <file>'s key won't open here: KeyUnreadable with the fix
//   read <file>        prints the address <file> opens to (the second process)
//   clean              deletes every item this run left in the store
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adoptPendingKey,
  adoptRenewalKey,
  forgetRenewalKey,
  type KeyStore,
  KeyStoreRefused,
  KeyUnreadable,
  newAgentAccount,
  pendingKeyFile,
  renewalKeyFile,
  storedAgentAccount,
  systemKeyStore,
} from "../src/agentKey";

const SERVICE = `dreamcash-mcp-ci-${process.env.GITHUB_RUN_ID ?? process.pid}`;
const [mode = "", arg = ""] = process.argv.slice(2);
const script = process.argv[1] ?? "";

let failures = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
  const shown = detail === undefined ? "" : ` ${JSON.stringify(detail)}`;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${shown}`);
  if (!ok) failures += 1;
};

const store: KeyStore = { ...systemKeyStore(), service: SERVICE };

const recordOf = async (file: string) =>
  JSON.parse(await readFile(file, "utf8")) as Record<string, string>;
const fingerprint = async (file: string) =>
  createHash("sha256")
    .update(await readFile(file, "utf8"))
    .digest("hex");
const timed = async <T>(work: () => Promise<T>) => {
  const started = Date.now();
  const value = await work();
  return { value, ms: Date.now() - started };
};

// the store's own CLI, outside the package
const security = (...args: string[]) =>
  spawnSync("/usr/bin/security", args, { encoding: "utf8" });
const secretTool = (...args: string[]) =>
  spawnSync("secret-tool", args, { encoding: "utf8" });
const inStore = (record: Record<string, string>) => {
  if (record.store === "keychain") {
    return (
      security(
        "find-generic-password",
        "-s",
        SERVICE,
        "-a",
        record.address,
        record.keychain,
      ).status === 0
    );
  }
  if (record.store === "secret-service") {
    const found = secretTool("lookup", "service", SERVICE, "account", record.address);
    return found.status === 0 && found.stdout.trim() !== "";
  }
  return Boolean(record.protected);
};
const deleteFromStore = (record: Record<string, string>) => {
  if (record.store === "keychain") {
    security("delete-generic-password", "-s", SERVICE, "-a", record.address, record.keychain);
  }
  if (record.store === "secret-service") {
    secretTool("clear", "service", SERVICE, "account", record.address);
  }
};

const readInAnotherProcess = (file: string) =>
  spawnSync(process.execPath, [script, "read", file], { encoding: "utf8" });

// one MCP session of a published version, through npx
const oldVersion = async (
  version: string,
  keyFile: string,
  calls: Record<string, unknown>[],
) => {
  const child = spawn("npx", ["-y", `@dreamcash-org/mcp@${version}`], {
    env: {
      ...process.env,
      DREAMCASH_AGENT_KEY_FILE: keyFile,
      DREAMCASH_API_URL: "http://127.0.0.1:9",
    },
    shell: process.platform === "win32",
    stdio: ["pipe", "pipe", "inherit"],
  });
  const replies = new Map<number, { result: { content: { text: string }[] } }>();
  let buffered = "";
  child.stdout.on("data", (chunk) => {
    buffered += chunk;
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const message = JSON.parse(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      if (message.id) replies.set(message.id, message);
    }
  });
  const ask = async (id: number, method: string, params: unknown) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    for (let waited = 0; !replies.has(id); waited += 100) {
      if (waited > 180_000) throw new Error(`${version} never answered ${method}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return replies.get(id);
  };
  await ask(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "store-check", version: "0" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const answers = [];
  for (const [index, args] of calls.entries()) {
    const reply = await ask(2 + index, "tools/call", {
      name: "connect_dreamcash",
      arguments: args,
    });
    answers.push(JSON.parse(reply?.result.content[0]?.text ?? "{}"));
  }
  child.kill();
  return answers;
};

const sealCheck = async (expected: string) => {
  const dir = await mkdtemp(join(tmpdir(), "dc-store-"));
  const file = join(dir, ".dreamcash", "agent-key.json");
  console.log(`     ${process.platform}: sealWith ${store.sealWith ?? "none"}`);
  try {
    const { value: first, ms } = await timed(() => newAgentAccount(file, store));
    const record = await recordOf(file);
    const where = record.privateKey ? "file" : record.store;
    check(`a new key lands in the ${expected}`, (where === "file") === (expected === "file"), { where, ms });
    check("no dialog held it up", ms < 10_000, { ms });
    check("read back", (await storedAgentAccount(file, store))?.address === first.address);
    const other = readInAnotherProcess(file);
    check("a second process reads it", other.stdout.trim() === first.address, other.stderr.trim() || undefined);
    if (expected === "file") return;

    check("the file holds no key", !("privateKey" in record));
    check("the store holds it", inStore(record));
    const pending = await newAgentAccount(pendingKeyFile(file), store);
    await adoptPendingKey(pending.address, file, store);
    check("the adopted pending key reads", (await storedAgentAccount(file, store))?.address === pending.address);

    // a renewal's new key: the agent's key once approved, or forgotten
    const renewed = await recordOf(file);
    const renewal = await newAgentAccount(renewalKeyFile(file), store);
    await adoptRenewalKey(renewal.address, file, store);
    check("the adopted renewal key reads", (await storedAgentAccount(file, store))?.address === renewal.address);
    if (renewed.store !== "dpapi") check("the renewed key left the store", !inStore(renewed));
    await newAgentAccount(renewalKeyFile(file), store);
    const refused = await recordOf(renewalKeyFile(file));
    await forgetRenewalKey(file, store);
    check("a forgotten renewal key is gone", !existsSync(renewalKeyFile(file)) && (refused.store === "dpapi" || !inStore(refused)));
    check("the agent's key still reads", (await storedAgentAccount(file, store))?.address === renewal.address);

    const adopted = await recordOf(file);
    if (record.store !== "dpapi") {
      check("the replaced key left the store", !inStore(record));
      deleteFromStore(adopted);
    } else {
      // only this user's DPAPI opens it: a changed blob doesn't
      await writeFile(file, JSON.stringify({ ...adopted, protected: `AA${adopted.protected?.slice(2)}` }));
    }
    const { value: error, ms: refusedMs } = await timed(() =>
      storedAgentAccount(file, store).catch((caught: unknown) => caught),
    );
    const cause = (error as KeyUnreadable)?.cause;
    check("a deleted key is KeyUnreadable with the fix", error instanceof KeyUnreadable && cause instanceof KeyStoreRefused, {
      fix: (cause as Error)?.message,
      ms: refusedMs,
    });

    // a version from before the stores meets a sealed key
    const sealed = await newAgentAccount(file, store);
    const before = await fingerprint(file);
    const answers = await oldVersion("0.3.4", file, [{}, { code: "K7QM2P" }]);
    check("0.3.4 refuses the sealed key", answers.every((answer) => answer.error?.code === "key_unreadable"), answers.map((answer) => answer.error?.code));
    check("0.3.4 leaves the file as it was", (await fingerprint(file)) === before);
    check("0.3.4 makes no key", !existsSync(pendingKeyFile(file)));
    check("the key still opens", (await storedAgentAccount(file, store))?.address === sealed.address);
    deleteFromStore(await recordOf(file));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

if (mode === "seal") await sealCheck(arg);
if (mode === "read") console.log((await storedAgentAccount(arg, store))?.address ?? "none");
if (mode === "keep") {
  const account = await newAgentAccount(arg, store);
  const record = await recordOf(arg);
  check("kept a sealed key", record.store === store.sealWith && !record.privateKey, { address: account.address, store: record.store });
}
if (mode === "refuse") {
  const { value: error, ms } = await timed(() => storedAgentAccount(arg, store).catch((caught: unknown) => caught));
  const cause = (error as KeyUnreadable)?.cause;
  check("a key whose store won't open is KeyUnreadable with the fix", error instanceof KeyUnreadable && cause instanceof KeyStoreRefused, { fix: (cause as Error)?.message, ms });
  check("no dialog held it up", ms < 10_000, { ms });
}
if (mode === "clean") {
  if (process.platform === "darwin" && arg) {
    while (security("delete-generic-password", "-s", SERVICE, arg).status === 0);
  }
  if (process.platform === "linux") secretTool("clear", "service", SERVICE);
  console.log(`     cleaned ${SERVICE}`);
}
process.exit(failures === 0 ? 0 : 1);
