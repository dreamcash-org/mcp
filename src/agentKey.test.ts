/// <reference types="bun" />
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  adoptPendingKey,
  type CommandOutcome,
  type KeyStore,
  KeyStoreRefused,
  KeyUnreadable,
  newAgentAccount,
  pendingKeyFile,
  type RunCommand,
  runCommand,
  storedAgentAccount,
  systemKeyStore,
  type VaultName,
} from "./agentKey";

const dirs: string[] = [];
const keyFile = async (folder = ".dreamcash") => {
  const dir = await mkdtemp(join(tmpdir(), "dreamcash-key-"));
  dirs.push(dir);
  return join(dir, folder, "agent-key.json");
};
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true })));
});

type Call = { command: string; args: string[]; input: string };
const ok = (stdout = ""): CommandOutcome => ({ code: 0, stdout, stderr: "" });

/**
 * `security`, `secret-tool` and PowerShell's DPAPI, kept in memory; `refuse`
 * answers a call in their place, as a locked or missing store would.
 */
const fakeStores = (
  refuse: (call: Call) => CommandOutcome | undefined = () => undefined,
) => {
  const items = new Map<string, string>();
  const calls: Call[] = [];
  const run: RunCommand = async (command, args, input = "") => {
    const call = { command, args, input };
    calls.push(call);
    const refused = refuse(call);
    if (refused) return refused;
    if (command === "/bin/launchctl") return ok("Aqua\n");
    if (command === "/usr/bin/osascript") return ok("unlocked\n");
    if (command === "busctl") return ok("b false\n");
    if (command === "/usr/bin/security") return security(args, input);
    if (command === "secret-tool") return secretTool(args, input);
    if (command.endsWith("powershell.exe")) return powershell(args, input);
    throw new Error(`no such command: ${command}`);
  };
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
  const security = (args: string[], input: string) => {
    const [verb, ...rest] = args[0] === "-i" ? input.trim().split(" ") : args;
    const id = `${flag(rest, "-s")}/${flag(rest, "-a")}`;
    if (verb === "add-generic-password") {
      items.set(id, flag(rest, "-w") ?? "");
      return ok();
    }
    const item = items.get(id);
    if (item === undefined) return { code: 44, stdout: "", stderr: "missing" };
    if (verb === "delete-generic-password") items.delete(id);
    return ok(verb === "find-generic-password" ? `${item}\n` : "");
  };
  const secretTool = (args: string[], input: string) => {
    const id = `${flag(args, "service")}/${flag(args, "account")}`;
    if (args[0] === "store") items.set(id, input);
    if (args[0] === "clear") items.delete(id);
    // a missing item: exit 1 and no output, like secret-tool
    if (args[0] === "lookup") {
      return items.has(id)
        ? ok(items.get(id))
        : { code: 1, stdout: "", stderr: "" };
    }
    return ok();
  };
  const powershell = (args: string[], input: string) => {
    const script = args.at(-1) ?? "";
    return script.includes("::Unprotect(")
      ? ok(Buffer.from(input.replace(/^sealed:/, ""), "base64").toString())
      : ok(`sealed:${Buffer.from(input).toString("base64")}`);
  };
  return { items, calls, run };
};

// a desktop session, where every store lasts
// a home folder with a login keychain file, as macOS keeps it
const FAKE_HOME = await mkdtemp(join(tmpdir(), "dreamcash-home-"));
await mkdir(join(FAKE_HOME, "Library", "Keychains"), { recursive: true });
await writeFile(
  join(FAKE_HOME, "Library", "Keychains", "login.keychain-db"),
  "",
);
afterAll(() => rm(FAKE_HOME, { recursive: true }));
const DESKTOP = {
  HOME: FAKE_HOME,
  DISPLAY: ":0",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/b",
};
const storeOf = (
  sealWith: VaultName,
  run: RunCommand,
  env: NodeJS.ProcessEnv = DESKTOP,
): KeyStore => ({ sealWith, service: "dreamcash-mcp", run, env });

const plainKeyFile = async (file: string) => {
  const privateKey = generatePrivateKey();
  const { address } = privateKeyToAccount(privateKey);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(
    file,
    JSON.stringify({ address, privateKey, createdAt: "2026-11-01" }),
    { mode: 0o600 },
  );
  return { address, privateKey, text: await readFile(file, "utf8") };
};

const recordIn = async (file: string) =>
  JSON.parse(await readFile(file, "utf8")) as Record<string, string>;

// no argument of any call carries the key, with or without its 0x
const argsNeverCarry = (calls: Call[], privateKey: string) => {
  const bare = privateKey.slice(2).toLowerCase();
  for (const { args } of calls) {
    for (const arg of args) expect(arg.toLowerCase()).not.toContain(bare);
  }
};

const VAULTS: VaultName[] = ["keychain", "secret-service", "dpapi"];

describe.each(VAULTS)("a key kept in %s", (vault) => {
  test("is in the store, not in the file, and passes on stdin only", async () => {
    const file = await keyFile();
    const stores = fakeStores();
    const store = storeOf(vault, stores.run);
    const created = await newAgentAccount(file, store);

    const record = await recordIn(file);
    expect(record).toMatchObject({ address: created.address, store: vault });
    expect(record.privateKey).toBeUndefined();
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await storedAgentAccount(file, store))?.address).toBe(
      created.address,
    );
    // the key went to the store on stdin, and no argument ever named it
    const inputs = stores.calls.map((call) => call.input).join(" ");
    const [privateKey] = inputs.match(/0x[0-9a-f]{64}/) ?? [""];
    expect(record.note).toContain("0.3.5 or newer");
    expect(privateKeyToAccount(privateKey as `0x${string}`).address).toBe(
      created.address,
    );
    argsNeverCarry(stores.calls, privateKey);
  });

  test("leaves a plain key file from an earlier version exactly as it is", async () => {
    const file = await keyFile();
    const plain = await plainKeyFile(file);
    const stores = fakeStores();
    const store = storeOf(vault, stores.run);
    expect((await storedAgentAccount(file, store))?.address).toBe(
      plain.address,
    );
    expect((await storedAgentAccount(file, store))?.address).toBe(
      plain.address,
    );
    expect(await readFile(file, "utf8")).toBe(plain.text);
    expect(stores.calls).toEqual([]);
    expect(stores.items.size).toBe(0);
  });

  test("keeps a new key the store gives back wrong in the file, and drops the store's copy", async () => {
    const file = await keyFile();
    const other = generatePrivateKey();
    const stores = fakeStores(({ command, args }) => {
      const reading =
        args.includes("find-generic-password") ||
        args.includes("lookup") ||
        (command.endsWith("powershell.exe") &&
          args.at(-1)?.includes("::Unprotect("));
      return reading ? ok(other) : undefined;
    });
    const created = await newAgentAccount(file, storeOf(vault, stores.run));
    expect(await recordIn(file)).toMatchObject({
      address: created.address,
      privateKey: expect.any(String),
    });
    expect(stores.items.size).toBe(0);
  });

  test("that the store can't give back is unreadable, and never makes a new key", async () => {
    const file = await keyFile();
    const stores = fakeStores();
    const store = storeOf(vault, stores.run);
    await newAgentAccount(file, store);
    const recordBefore = await readFile(file, "utf8");
    const locked = storeOf(
      vault,
      fakeStores(() => ({
        code: 36,
        stdout: "",
        stderr: "User interaction is not allowed.",
      })).run,
    );
    await expect(storedAgentAccount(file, locked)).rejects.toBeInstanceOf(
      KeyUnreadable,
    );
    // the item gone from the store: still the user's to fix, never "no key"
    stores.items.clear();
    if (vault !== "dpapi") {
      await expect(storedAgentAccount(file, store)).rejects.toBeInstanceOf(
        KeyUnreadable,
      );
    }
    expect(await readFile(file, "utf8")).toBe(recordBefore);
    expect((await readdir(dirname(file))).sort()).toEqual([
      ".gitignore",
      "agent-key.json",
    ]);
  });

  test("pending, becomes the agent's key once adopted, and the replaced one leaves the store", async () => {
    const file = await keyFile();
    const stores = fakeStores();
    const store = storeOf(vault, stores.run);
    const paired = await newAgentAccount(file, store);
    const pending = await newAgentAccount(pendingKeyFile(file), store);
    expect(await recordIn(pendingKeyFile(file))).toMatchObject({
      address: pending.address,
      store: vault,
    });
    expect((await storedAgentAccount(file, store))?.address).toBe(
      paired.address,
    );

    await adoptPendingKey(pending.address, file, store);
    // another process on this folder adopts it too: nothing is lost
    await adoptPendingKey(pending.address, file, store);
    expect((await storedAgentAccount(file, store))?.address).toBe(
      pending.address,
    );
    expect(
      await storedAgentAccount(pendingKeyFile(file), store),
    ).toBeUndefined();
    const kept = [...stores.items.keys()];
    expect(kept).not.toContain(`dreamcash-mcp/${paired.address}`);
    if (vault !== "dpapi") {
      expect(kept).toEqual([`dreamcash-mcp/${pending.address}`]);
    }
  });
});

describe("a new key stays in the file where the store won't open on later starts", () => {
  const keptIn = async (
    vault: VaultName,
    env: NodeJS.ProcessEnv,
    answer: (call: Call) => CommandOutcome | undefined = () => undefined,
  ) => {
    const file = await keyFile();
    const stores = fakeStores(answer);
    await newAgentAccount(file, storeOf(vault, stores.run, env));
    const inFile = Boolean((await recordIn(file)).privateKey);
    expect(stores.items.size).toBe(inFile ? 0 : 1);
    return inFile ? "file" : "store";
  };
  const SSH = { SSH_CONNECTION: "10.0.0.2 52000 10.0.0.1 22" };
  const managedBy = (session: string) => (call: Call) =>
    call.command === "/bin/launchctl" ? ok(`${session}\n`) : undefined;

  test("macOS: no login keychain under HOME, never asking security to store anywhere", async () => {
    // with no keychain to store in, security asks the user in a dialog
    const emptyHome = dirname(await keyFile());
    const stores = fakeStores();
    const file = join(emptyHome, ".dreamcash", "agent-key.json");
    await newAgentAccount(
      file,
      storeOf("keychain", stores.run, { HOME: emptyHome }),
    );
    expect((await recordIn(file)).privateKey).toBeDefined();
    expect(stores.calls).toEqual([]);
    const spaced = join(emptyHome, "John Smith");
    await mkdir(join(spaced, "Library", "Keychains"), { recursive: true });
    await writeFile(
      join(spaced, "Library", "Keychains", "login.keychain-db"),
      "",
    );
    expect(await keptIn("keychain", { HOME: spaced })).toBe("file");
  });

  test("macOS: a locked login keychain, asked only for its lock state", async () => {
    const locked = (call: Call) =>
      call.command === "/usr/bin/osascript" ? ok("locked\n") : undefined;
    expect(await keptIn("keychain", DESKTOP, locked)).toBe("file");
  });

  test("macOS: every security call names the login keychain, and the record keeps it", async () => {
    const file = await keyFile();
    const stores = fakeStores();
    const loginKeychain = join(
      FAKE_HOME,
      "Library",
      "Keychains",
      "login.keychain-db",
    );
    const created = await newAgentAccount(
      file,
      storeOf("keychain", stores.run),
    );
    expect(await recordIn(file)).toMatchObject({ keychain: loginKeychain });
    await storedAgentAccount(file, storeOf("keychain", stores.run));
    const security = stores.calls.filter(
      (call) => call.command === "/usr/bin/security",
    );
    expect(security.length).toBeGreaterThan(2);
    for (const { args, input } of security) {
      expect(`${args.join(" ")} ${input}`.trim()).toEndWith(loginKeychain);
    }
    // a keychain that's gone for this agent (another HOME, a sandbox)
    await rm(loginKeychain);
    const error = await storedAgentAccount(
      file,
      storeOf("keychain", stores.run),
    ).catch((caught: unknown) => caught);
    expect(((error as KeyUnreadable).cause as Error).message).toContain(
      "isn't there for this agent",
    );
    await writeFile(loginKeychain, "");
    expect(created.address).toBeDefined();
  });

  test("macOS: over SSH, or outside the logged-in desktop session", async () => {
    expect(await keptIn("keychain", { ...DESKTOP, ...SSH })).toBe("file");
    expect(
      await keptIn("keychain", { HOME: FAKE_HOME }, managedBy("Background")),
    ).toBe("file");
    expect(
      await keptIn("keychain", { HOME: FAKE_HOME }, managedBy("StandardIO")),
    ).toBe("file");
    expect(
      await keptIn("keychain", { HOME: FAKE_HOME }, managedBy("System")),
    ).toBe("file");
  });

  test("Linux: over SSH, without a desktop session, or with the keyring locked or absent", async () => {
    const bus = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/b" };
    expect(await keptIn("secret-service", { ...DESKTOP, ...SSH })).toBe("file");
    // a headless service, e.g. a systemd user service on a Raspberry Pi
    expect(await keptIn("secret-service", bus)).toBe("file");
    const keyring = (answer: CommandOutcome) => (call: Call) =>
      call.command === "busctl" ? answer : undefined;
    expect(
      await keptIn("secret-service", DESKTOP, keyring(ok("b true\n"))),
    ).toBe("file");
    expect(
      await keptIn(
        "secret-service",
        DESKTOP,
        keyring({ code: 1, stdout: "", stderr: "Unknown object" }),
      ),
    ).toBe("file");
    expect(
      await keptIn("secret-service", { ...bus, XDG_SESSION_TYPE: "wayland" }),
    ).toBe("store");
  });
});

describe("a stored key that won't open tells the user the fix", () => {
  const refusal = async (
    vault: VaultName,
    answer: (call: Call) => CommandOutcome | undefined,
  ) => {
    const file = await keyFile();
    const stores = fakeStores();
    await newAgentAccount(file, storeOf(vault, stores.run));
    const error = await storedAgentAccount(
      file,
      storeOf(vault, fakeStores(answer).run),
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(KeyUnreadable);
    const { cause } = error as KeyUnreadable;
    expect(cause).toBeInstanceOf(KeyStoreRefused);
    return (cause as Error).message;
  };
  const exit =
    (code: number, stderr = "") =>
    () => ({
      code,
      stdout: "",
      stderr,
    });

  test("a locked keychain: start from the desktop or unlock it", async () => {
    // security would ask the user to unlock it in a dialog: never called
    const message = await refusal("keychain", (call) =>
      call.command === "/usr/bin/osascript"
        ? ok("locked\n")
        : call.command === "/usr/bin/security"
          ? exit(99, "would show a dialog")()
          : undefined,
    );
    expect(message).toContain("locked");
    expect(message).toContain(
      `security unlock-keychain ${join(FAKE_HOME, "Library", "Keychains", "login.keychain-db")}`,
    );
  });

  test("a deleted keychain item: connect again", async () => {
    const missing = (call: Call) =>
      call.args[0] === "find-generic-password" ? exit(44)() : undefined;
    expect(await refusal("keychain", missing)).toContain("new code");
  });

  test("a locked keyring: log in to the desktop", async () => {
    expect(await refusal("secret-service", exit(1))).toContain(
      "log in to this machine's desktop",
    );
  });

  test("DPAPI: run as the Windows user that saved it", async () => {
    expect(await refusal("dpapi", exit(1, "Key not valid"))).toContain(
      "Windows user that saved it",
    );
  });

  test("a store this version doesn't know: update", async () => {
    const file = await keyFile();
    await mkdir(dirname(file), { recursive: true });
    const { address } = privateKeyToAccount(generatePrivateKey());
    await writeFile(file, JSON.stringify({ address, store: "tpm" }));
    const error = await storedAgentAccount(file).catch((caught) => caught);
    expect((error as KeyUnreadable).cause).toBeInstanceOf(KeyStoreRefused);
    expect(((error as KeyUnreadable).cause as Error).message).toContain(
      "@latest",
    );
  });
});

describe("the key store a machine gets", () => {
  test("is its OS's store, the file elsewhere, and the file whenever DREAMCASH_AGENT_KEY_FILE is set", () => {
    const sealWith = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) =>
      systemKeyStore({ platform, env }).sealWith;
    expect(sealWith("darwin")).toBe("keychain");
    expect(sealWith("win32")).toBe("dpapi");
    expect(
      sealWith("linux", { DBUS_SESSION_BUS_ADDRESS: "unix:path=/b" }),
    ).toBe("secret-service");
    expect(sealWith("linux")).toBeUndefined();
    expect(sealWith("freebsd")).toBeUndefined();
    const forced = { DREAMCASH_AGENT_KEY_FILE: "/k.json" };
    for (const platform of ["darwin", "win32", "linux"] as const) {
      expect(
        sealWith(platform, { ...forced, DBUS_SESSION_BUS_ADDRESS: "x" }),
      ).toBeUndefined();
    }
  });

  test("forced to the file, keeps a new key there and calls no store", async () => {
    const file = await keyFile();
    const stores = fakeStores();
    const store = systemKeyStore({
      platform: "darwin",
      env: { DREAMCASH_AGENT_KEY_FILE: file },
      run: stores.run,
    });
    const created = await newAgentAccount(file, store);
    expect(await recordIn(file)).toMatchObject({
      address: created.address,
      privateKey: expect.any(String),
    });
    await storedAgentAccount(file, store);
    expect(stores.calls).toEqual([]);
  });

  test("falls back to the file for a new key when the store won't take it", async () => {
    const file = await keyFile();
    const stores = fakeStores(() => ({ code: 1, stdout: "", stderr: "no" }));
    const created = await newAgentAccount(
      file,
      storeOf("secret-service", stores.run),
    );
    expect((await recordIn(file)).privateKey).toBeDefined();
    expect((await storedAgentAccount(file))?.address).toBe(created.address);
  });
});

describe("the key's folder", () => {
  test("named .dreamcash is ignored by git; any other is left alone", async () => {
    const file = await keyFile();
    await newAgentAccount(file);
    expect(await readFile(join(dirname(file), ".gitignore"), "utf8")).toBe(
      "*\n",
    );
    const own = await keyFile("my-keys");
    await newAgentAccount(own);
    expect(await readdir(dirname(own))).toEqual(["agent-key.json"]);
  });

  test("keeps a .gitignore it finds there", async () => {
    const file = await keyFile();
    await mkdir(dirname(file), { recursive: true });
    await writeFile(join(dirname(file), ".gitignore"), "mine\n");
    await newAgentAccount(file);
    expect(await readFile(join(dirname(file), ".gitignore"), "utf8")).toBe(
      "mine\n",
    );
  });
});

describe("the command runner", () => {
  test("hands input over stdin and reads the exit code", async () => {
    expect(await runCommand("cat", [], "0xsecret")).toEqual(ok("0xsecret"));
    expect((await runCommand("sh", ["-c", "exit 44"])).code).toBe(44);
    await expect(runCommand("no-such-command-here", [])).rejects.toThrow();
  });
});
