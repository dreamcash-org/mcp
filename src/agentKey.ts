import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { type Address, type Hex, isHex, type LocalAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

export const defaultKeyFile = () =>
  process.env.DREAMCASH_AGENT_KEY_FILE ??
  join(homedir(), ".dreamcash", "agent-key.json");

/** A new pairing's key, until the user approves it; the paired key keeps working meanwhile */
export const pendingKeyFile = (file: string) => `${file}.pending`;

export type CommandOutcome = { code: number; stdout: string; stderr: string };
/** Runs a command; a key only ever travels in `input` (stdin) or stdout, never in `args` */
export type RunCommand = (
  command: string,
  args: string[],
  input?: string,
) => Promise<CommandOutcome>;

const COMMAND_TIMEOUT_MS = 15_000;

export const runCommand: RunCommand = (command, args, input = "") =>
  new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { timeout: COMMAND_TIMEOUT_MS, windowsHide: true },
      (error, stdout, stderr) => {
        // not started, or killed on timeout: no exit code to read
        if (error && typeof error.code !== "number") return reject(error);
        resolve({ code: Number(error?.code ?? 0), stdout, stderr });
      },
    );
    // a command that never started closes its stdin under the write
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });

export type VaultName = "keychain" | "secret-service" | "dpapi";

/** A key kept in the file itself, as every key was before the OS stores */
type PlainRecord = { address?: string; privateKey: Hex; createdAt?: string };
/** A key kept in an OS store; the file only says which store and which key */
type SealedRecord = {
  address: Address;
  store: VaultName;
  /** DPAPI's encrypted key, which only this user on this machine can open */
  protected?: string;
  createdAt: string;
};
type KeyRecord = PlainRecord | SealedRecord;

type Vault = {
  /** Keeps the key; answers what the record needs to find it again */
  seal: (address: Address, privateKey: Hex) => Promise<{ protected?: string }>;
  open: (record: SealedRecord) => Promise<string>;
  forget: (record: SealedRecord) => Promise<void>;
};

export type KeyStore = {
  /** Where new keys go; without one they stay in the key file */
  sealWith?: VaultName;
  /** The keychain service / keyring attribute the keys are kept under */
  service: string;
  run: RunCommand;
};

const KEY_SERVICE = "dreamcash-mcp";

/** Keys in the file only; keys an OS store already holds stay readable */
export const KEY_FILE_ONLY: KeyStore = {
  service: KEY_SERVICE,
  run: runCommand,
};

/**
 * The store this machine offers: the macOS login keychain, DPAPI on Windows,
 * the Secret Service on a Linux desktop session, else the file.
 * DREAMCASH_AGENT_KEY_FILE always means the file.
 */
export const systemKeyStore = ({
  platform = process.platform,
  env = process.env,
  run = runCommand,
}: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: RunCommand;
} = {}): KeyStore => {
  const sealWith = (): VaultName | undefined => {
    if (env.DREAMCASH_AGENT_KEY_FILE) return undefined;
    if (platform === "darwin") return "keychain";
    if (platform === "win32") return "dpapi";
    if (platform === "linux" && env.DBUS_SESSION_BUS_ADDRESS) {
      return "secret-service";
    }
    return undefined;
  };
  return { sealWith: sealWith(), service: KEY_SERVICE, run };
};

const succeeded = (store: string, { code, stderr }: CommandOutcome) => {
  if (code === 0) return;
  // the macOS keychain answers errSecInteractionNotAllowed (-25308) when it is
  // locked and can't ask to be unlocked, e.g. over SSH
  const hint =
    store === "the macOS keychain" && code === 36
      ? " It is locked: unlock it (`security unlock-keychain`) and try again."
      : "";
  throw new Error(
    `${store} refused (exit ${code}): ${stderr.trim() || "no reason given"}.${hint}`,
  );
};

const SECURITY = "/usr/bin/security";

const keychain = ({ run, service }: KeyStore): Vault => {
  const store = "the macOS keychain";
  return {
    seal: async (address, privateKey) => {
      // `security -i` reads the command from stdin, so the key never shows in
      // the process list; an item `security` made, it reads again silently
      succeeded(
        store,
        await run(
          SECURITY,
          ["-i"],
          `add-generic-password -U -s ${service} -a ${address} -w ${privateKey}\n`,
        ),
      );
      return {};
    },
    open: async ({ address }) => {
      const outcome = await run(SECURITY, [
        "find-generic-password",
        "-s",
        service,
        "-a",
        address,
        "-w",
      ]);
      succeeded(store, outcome);
      return outcome.stdout.trim();
    },
    forget: async ({ address }) => {
      await run(SECURITY, [
        "delete-generic-password",
        "-s",
        service,
        "-a",
        address,
      ]);
    },
  };
};

const secretService = ({ run, service }: KeyStore): Vault => {
  const store = "the keyring (secret-tool)";
  const attributes = (address: Address) => [
    "service",
    service,
    "account",
    address,
  ];
  return {
    seal: async (address, privateKey) => {
      succeeded(
        store,
        await run(
          "secret-tool",
          ["store", "--label=Dreamcash MCP agent key", ...attributes(address)],
          privateKey,
        ),
      );
      return {};
    },
    open: async ({ address }) => {
      const outcome = await run("secret-tool", [
        "lookup",
        ...attributes(address),
      ]);
      succeeded(store, outcome);
      // secret-tool answers a missing item with nothing at all
      if (!outcome.stdout.trim()) throw new Error(`${store} has no such key`);
      return outcome.stdout.trim();
    },
    forget: async ({ address }) => {
      await run("secret-tool", ["clear", ...attributes(address)]);
    },
  };
};

const POWERSHELL = win32.join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
);
// reads stdin and writes stdout, so neither the key nor its blob is an argument
const dpapiScript = (convert: string) =>
  `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); ${convert}`;
const PROTECT = dpapiScript(
  "[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($in), $null, 'CurrentUser')))",
);
const UNPROTECT = dpapiScript(
  "[Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in), $null, 'CurrentUser')))",
);

const dpapi = ({ run }: KeyStore): Vault => {
  const store = "Windows DPAPI (PowerShell)";
  const powershell = async (script: string, input: string) => {
    const outcome = await run(
      POWERSHELL,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      input,
    );
    succeeded(store, outcome);
    return outcome.stdout.trim();
  };
  return {
    seal: async (_address, privateKey) => ({
      protected: await powershell(PROTECT, privateKey),
    }),
    open: async (record) => {
      if (!record.protected) throw new Error("it holds no encrypted key");
      return powershell(UNPROTECT, record.protected);
    },
    forget: async () => {},
  };
};

const VAULTS: Record<VaultName, (store: KeyStore) => Vault> = {
  keychain,
  "secret-service": secretService,
  dpapi,
};

const vaultOf = (name: string, store: KeyStore) => {
  const vault = VAULTS[name as VaultName];
  if (!vault) throw new Error(`it names a store this package doesn't know`);
  return vault(store);
};

/** A key file that's there but can't be read: never a reason to make a new key */
export class KeyUnreadable extends Error {
  constructor(
    readonly file: string,
    cause: unknown,
  ) {
    super(`the agent key at ${file} couldn't be read`, { cause });
  }
}

const readRecord = async (file: string): Promise<KeyRecord | undefined> => {
  try {
    return JSON.parse(await readFile(file, "utf8")) as KeyRecord;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // ENOTDIR: a parent of the path is a file, so the key can't be there
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new KeyUnreadable(file, error);
  }
};

const isSealed = (record: KeyRecord): record is SealedRecord =>
  "store" in record;

const accountFrom = (privateKey: string) => {
  if (!isHex(privateKey)) throw new Error("it holds no private key");
  return privateKeyToAccount(privateKey);
};

const keyIn = async (record: KeyRecord, store: KeyStore) => {
  if (!isSealed(record)) return record.privateKey;
  const privateKey = await vaultOf(record.store, store).open(record);
  if (accountFrom(privateKey).address !== record.address) {
    throw new Error(`the store holds another key than ${record.address}`);
  }
  return privateKey;
};

/** The key kept in the store, proven by reading it back */
const sealed = async (
  store: KeyStore,
  sealWith: VaultName,
  privateKey: Hex,
  createdAt: string,
): Promise<SealedRecord> => {
  const vault = vaultOf(sealWith, store);
  const { address } = privateKeyToAccount(privateKey);
  const record: SealedRecord = {
    address,
    store: sealWith,
    ...(await vault.seal(address, privateKey)),
    createdAt,
  };
  if (accountFrom(await vault.open(record)).address !== address) {
    throw new Error(`${sealWith} gave back another key`);
  }
  return record;
};

/**
 * Written whole or not at all, readable only by this machine's user: a
 * half-written key file would lose the key.
 */
const writeRecord = async (file: string, record: KeyRecord) => {
  const folder = dirname(file);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (basename(folder) === ".dreamcash") {
    // a `git add -A` in a repository above it never takes the key
    await writeFile(join(folder, ".gitignore"), "*\n", { flag: "wx" }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
  }
  const written = `${file}.tmp`;
  // created here, never opened through whatever was at that path (a link
  // someone else planted would take the key where they chose)
  await rm(written, { force: true });
  await writeFile(written, JSON.stringify(record, null, 2), {
    mode: 0o600,
    flag: "wx",
  });
  await chmod(written, 0o600);
  await rename(written, file);
};

/** The store's copy of a key the file no longer names */
const forgetStoredCopy = async (
  record: KeyRecord | undefined,
  store: KeyStore,
) => {
  if (!record || !isSealed(record)) return;
  await vaultOf(record.store, store)
    .forget(record)
    .catch(() => {});
};

// Moves a key out of its plain file into the store; any failure leaves the
// file as it was, so the key is never lost on the way.
const moveIntoStore = async (
  file: string,
  { privateKey, createdAt }: PlainRecord,
  store: KeyStore,
) => {
  if (!store.sealWith) return;
  try {
    const record = await sealed(
      store,
      store.sealWith,
      privateKey,
      createdAt ?? new Date().toISOString(),
    );
    await writeRecord(file, record);
  } catch {
    // the plain file still holds the key; it moves on a later start
  }
};

/** The agent's saved key; undefined only when there is none */
export const storedAgentAccount = async (
  file = defaultKeyFile(),
  store = KEY_FILE_ONLY,
): Promise<LocalAccount | undefined> => {
  const record = await readRecord(file);
  if (!record) return undefined;
  let account: LocalAccount;
  try {
    account = accountFrom(await keyIn(record, store));
  } catch (error) {
    throw new KeyUnreadable(file, error);
  }
  if (!isSealed(record)) await moveIntoStore(file, record, store);
  return account;
};

/**
 * A fresh key, replacing any before it, in the OS store when it takes one
 * (else in the file). HL advises a new API wallet per approval.
 */
export const newAgentAccount = async (
  file = defaultKeyFile(),
  store = KEY_FILE_ONLY,
): Promise<LocalAccount> => {
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  const createdAt = new Date().toISOString();
  const record: KeyRecord = (store.sealWith &&
    (await sealed(store, store.sealWith, privateKey, createdAt).catch(
      () => undefined,
    ))) || { address: account.address, privateKey, createdAt };
  const replaced = await readRecord(file).catch(() => undefined);
  try {
    await writeRecord(file, record);
  } catch (error) {
    await forgetStoredCopy(record, store);
    throw error;
  }
  await forgetStoredCopy(replaced, store);
  return account;
};

/** The user approved the pending key: it becomes the agent's key */
export const adoptPendingKey = async (file: string, store = KEY_FILE_ONLY) => {
  const pending = await readRecord(pendingKeyFile(file)).catch(() => undefined);
  const replaced = await readRecord(file).catch(() => undefined);
  await rename(pendingKeyFile(file), file);
  if (replaced?.address !== pending?.address) {
    await forgetStoredCopy(replaced, store);
  }
};
