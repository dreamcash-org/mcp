import { execFile } from "node:child_process";
import {
  access,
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

/** A renewal's new key, until the main wallet approves it; the key it renews trades meanwhile */
export const renewalKeyFile = (file: string) => `${file}.renewal`;

/** The product the agent runs in, as it last told connect_dreamcash */
const runsInFile = (file: string) => `${file}.runs-in`;

export const storedRunsIn = (file: string) =>
  readFile(runsInFile(file), "utf8").catch(() => undefined);

// only picks the agent's badge, so failing to save it never stops a call
export const saveRunsIn = async (file: string, product: string) => {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    .then(() => writeFile(runsInFile(file), product))
    .catch(() => {});
};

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

/** A key kept in the file itself: every key from before 0.3.5, and wherever no store lasts */
type PlainRecord = { address?: string; privateKey: Hex; createdAt?: string };
/** A key kept in an OS store; the file only says which store and which key */
type SealedRecord = {
  address: Address;
  store: VaultName;
  /** DPAPI's encrypted key, which only this user on this machine can open */
  protected?: string;
  /** the macOS keychain file that holds the key */
  keychain?: string;
  createdAt: string;
  /** for whoever opens the file, e.g. after an older version refused it */
  note?: string;
};
type KeyRecord = PlainRecord | SealedRecord;

// versions before 0.3.5 can't read a sealed record and refuse it without
// touching it; this says why to anyone who opens the file
const SEALED_NOTE =
  "This agent's key is kept in this system's password store. Dreamcash MCP 0.3.5 or newer reads it: run npx -y @dreamcash-org/mcp@latest.";

type Vault = {
  /**
   * The store will still open on later starts without anyone at the
   * machine: a store that opens only now would strand the key.
   */
  lasts: () => Promise<boolean>;
  /** Keeps the key; answers what the record needs to find it again */
  seal: (
    address: Address,
    privateKey: Hex,
  ) => Promise<{ protected?: string; keychain?: string }>;
  open: (record: SealedRecord) => Promise<string>;
  forget: (record: SealedRecord) => Promise<void>;
};

export type KeyStore = {
  /** Where new keys go when it lasts; otherwise they stay in the key file */
  sealWith?: VaultName;
  /** The keychain service / keyring attribute the keys are kept under */
  service: string;
  run: RunCommand;
  env: NodeJS.ProcessEnv;
};

const KEY_SERVICE = "dreamcash-mcp";

/** Keys in the file only; keys an OS store already holds stay readable */
export const KEY_FILE_ONLY: KeyStore = {
  service: KEY_SERVICE,
  run: runCommand,
  env: process.env,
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
  return { sealWith: sealWith(), service: KEY_SERVICE, run, env };
};

/** A store that won't give back a key it holds; the message is the user's fix */
export class KeyStoreRefused extends Error {}

// the first line only: PowerShell follows it with a screen of script context
const failed = (command: string, { code, stderr }: CommandOutcome) =>
  new Error(
    `${command} exited ${code}: ${stderr.trim().split(/\r?\n/)[0] || "no reason given"}`,
  );

const overSsh = (env: NodeJS.ProcessEnv) =>
  Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);

const SECURITY = "/usr/bin/security";
const LAUNCHCTL = "/bin/launchctl";
// errSecItemNotFound (-25300), as security's exit code
const KEYCHAIN_ITEM_NOT_FOUND = 44;

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

const OSASCRIPT = "/usr/bin/osascript";
// SecKeychainGetStatus only reads the lock state: unlike every `security`
// command, it never asks the user to unlock anything
const KEYCHAIN_STATUS = `ObjC.import("Security"); function run(argv) { const keychain = Ref(); if ($.SecKeychainOpen(argv[0], keychain) !== 0) return "unknown"; const status = Ref(); if ($.SecKeychainGetStatus(keychain[0], status) !== 0) return "unknown"; return status[0] & 1 ? "unlocked" : "locked"; }`;

const keychain = ({ run, service, env }: KeyStore): Vault => {
  // `security` finds the login keychain under HOME; with none there (a
  // sandboxed host, a harness's own HOME) it asks the user in a dialog, so
  // every call names the keychain file itself
  const loginKeychain = join(
    env.HOME ?? homedir(),
    "Library",
    "Keychains",
    "login.keychain-db",
  );
  // `security` asks the user to unlock a locked keychain in a dialog, so it
  // only ever touches an unlocked one
  const unlocked = async (file: string) =>
    (await exists(file)) &&
    (
      await run(OSASCRIPT, ["-l", "JavaScript", "-e", KEYCHAIN_STATUS, file])
    ).stdout.trim() === "unlocked";
  return {
    // The login keychain opens without asking only in the desktop session of
    // a logged-in user ("Aqua"); over SSH or from a daemon started before
    // login it is locked on later starts.
    lasts: async () =>
      !overSsh(env) &&
      // `security -i` splits its command line on spaces
      !/[\s"']/.test(loginKeychain) &&
      (await exists(loginKeychain)) &&
      (await run(LAUNCHCTL, ["managername"])).stdout.trim() === "Aqua" &&
      (await unlocked(loginKeychain)),
    seal: async (address, privateKey) => {
      // `security -i` reads the command from stdin, so the key never shows in
      // the process list; an item `security` made, it reads again silently
      const outcome = await run(
        SECURITY,
        ["-i"],
        `add-generic-password -U -s ${service} -a ${address} -w ${privateKey} ${loginKeychain}\n`,
      );
      if (outcome.code !== 0) throw failed("security", outcome);
      return { keychain: loginKeychain };
    },
    open: async ({ address, keychain: file = loginKeychain }) => {
      if (!(await exists(file))) {
        throw new KeyStoreRefused(
          `The keychain that holds this agent's key, ${file}, isn't there for this agent: it runs as another user, with another home folder, or in a sandbox that hides it. Run the agent as the macOS user that connected it, without a sandbox or HOME of its own.`,
        );
      }
      if (!(await unlocked(file))) {
        throw new KeyStoreRefused(
          `The macOS keychain that holds this agent's key, ${file}, is locked. It locks over SSH, when the agent starts before you log in to this Mac, and on sleep or after a while if Keychain Access is set to. Start the agent from your logged-in desktop session, or unlock the keychain first in the same shell: security unlock-keychain ${file}`,
        );
      }
      const outcome = await run(SECURITY, [
        "find-generic-password",
        "-s",
        service,
        "-a",
        address,
        "-w",
        file,
      ]);
      if (outcome.code === 0) return outcome.stdout.trim();
      if (outcome.code === KEYCHAIN_ITEM_NOT_FOUND) {
        throw new KeyStoreRefused(
          `The macOS keychain no longer holds this agent's key (item "${service}", account ${address}): it was deleted, e.g. in Keychain Access. If it's gone for good, connect again with a new code from the Dreamcash app (Settings › AI agents › Connect new agent).`,
        );
      }
      throw new KeyStoreRefused(
        `The macOS keychain didn't give back this agent's key (${failed("security", outcome).message}). Start the agent from your logged-in desktop session, or unlock the keychain first in the same shell: security unlock-keychain ${file}`,
      );
    },
    forget: async ({ address, keychain: file = loginKeychain }) => {
      if (!(await unlocked(file))) return;
      await run(SECURITY, [
        "delete-generic-password",
        "-s",
        service,
        "-a",
        address,
        file,
      ]);
    },
  };
};

const graphicalSession = (env: NodeJS.ProcessEnv) =>
  Boolean(env.DISPLAY || env.WAYLAND_DISPLAY) ||
  env.XDG_SESSION_TYPE === "x11" ||
  env.XDG_SESSION_TYPE === "wayland";

const secretService = ({ run, service, env }: KeyStore): Vault => {
  const attributes = (address: Address) => [
    "service",
    service,
    "account",
    address,
  ];
  return {
    // The keyring unlocks with the desktop login; over SSH or in a headless
    // service (a systemd user service on a Raspberry Pi) it stays locked or
    // isn't running on later starts. Locked now means it would prompt.
    lasts: async () => {
      if (overSsh(env) || !graphicalSession(env)) return false;
      const locked = await run("busctl", [
        "--user",
        "get-property",
        "org.freedesktop.secrets",
        "/org/freedesktop/secrets/aliases/default",
        "org.freedesktop.Secret.Collection",
        "Locked",
      ]);
      return locked.code === 0 && locked.stdout.trim() === "b false";
    },
    seal: async (address, privateKey) => {
      const outcome = await run(
        "secret-tool",
        ["store", "--label=Dreamcash MCP agent key", ...attributes(address)],
        privateKey,
      );
      if (outcome.code !== 0) throw failed("secret-tool", outcome);
      return {};
    },
    open: async ({ address }) => {
      const outcome = await run("secret-tool", [
        "lookup",
        ...attributes(address),
      ]);
      const privateKey = outcome.stdout.trim();
      if (outcome.code === 0 && privateKey) return privateKey;
      // secret-tool answers a missing key and a locked keyring alike
      throw new KeyStoreRefused(
        `The keyring doesn't give back this agent's key (${failed("secret-tool", outcome).message}). It unlocks when you log in to this machine's desktop, not over SSH or in a background service. Start the agent from your logged-in desktop session. If the key was deleted from the keyring, connect again with a new code from the Dreamcash app (Settings › AI agents › Connect new agent).`,
      );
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
  const powershell = async (script: string, input: string) => {
    const outcome = await run(
      POWERSHELL,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      input,
    );
    if (outcome.code !== 0) throw failed("PowerShell", outcome);
    return outcome.stdout.trim();
  };
  return {
    // DPAPI opens for the same Windows user whenever it runs, logged in or not
    lasts: async () => true,
    seal: async (_address, privateKey) => ({
      protected: await powershell(PROTECT, privateKey),
    }),
    open: async (record) => {
      try {
        return await powershell(UNPROTECT, record.protected ?? "");
      } catch (error) {
        throw new KeyStoreRefused(
          `Windows couldn't decrypt this agent's key (${(error as Error).message}). It opens only for the Windows user that saved it, on this machine: run the agent as that user.`,
        );
      }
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
  if (!vault) {
    throw new KeyStoreRefused(
      "This agent's key was saved by a newer Dreamcash MCP: run npx -y @dreamcash-org/mcp@latest.",
    );
  }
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

/**
 * The key kept in the store, proven by reading it back; undefined when this
 * machine has no store that lasts, or it refused: the key then stays in the file.
 */
const sealed = async (
  store: KeyStore,
  privateKey: Hex,
  createdAt: string,
): Promise<SealedRecord | undefined> => {
  if (!store.sealWith) return undefined;
  try {
    const vault = vaultOf(store.sealWith, store);
    if (!(await vault.lasts())) return undefined;
    const { address } = privateKeyToAccount(privateKey);
    const record: SealedRecord = {
      address,
      store: store.sealWith,
      ...(await vault.seal(address, privateKey)),
      createdAt,
      note: SEALED_NOTE,
    };
    if (accountFrom(await vault.open(record)).address !== address) {
      await vault.forget(record);
      return undefined;
    }
    return record;
  } catch {
    return undefined;
  }
};

/**
 * Written whole or not at all, readable only by this machine's user: a
 * half-written key file would lose the key.
 */
const writeRecord = async (file: string, record: KeyRecord) => {
  const folder = dirname(file);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (basename(folder) === ".dreamcash") {
    // a `git add -A` in a repository above it never takes the key; one
    // already there stays, and failing to write it never stops the key
    await writeFile(join(folder, ".gitignore"), "*\n", { flag: "wx" }).catch(
      () => {},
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

/**
 * The agent's saved key; undefined only when there is none. A key in a
 * plain file stays there as it is: only new keys go to the OS store.
 */
export const storedAgentAccount = async (
  file = defaultKeyFile(),
  store = KEY_FILE_ONLY,
): Promise<LocalAccount | undefined> => {
  const record = await readRecord(file);
  if (!record) return undefined;
  try {
    return accountFrom(await keyIn(record, store));
  } catch (error) {
    throw new KeyUnreadable(file, error);
  }
};

/**
 * A fresh key, replacing any before it, in the OS store when one lasts on
 * this machine (else in the file). HL advises a new API wallet per approval.
 */
export const newAgentAccount = async (
  file = defaultKeyFile(),
  store = KEY_FILE_ONLY,
): Promise<LocalAccount> => {
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  const createdAt = new Date().toISOString();
  const record: KeyRecord = (await sealed(store, privateKey, createdAt)) ?? {
    address: account.address,
    privateKey,
    createdAt,
  };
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

/**
 * A key file's key becomes the agent's key: a pairing's pending key, or a
 * renewal's. Another process on this folder may have done it already.
 */
const adoptKeyFile = async (
  address: Address,
  from: string,
  file: string,
  store: KeyStore,
) => {
  const replaced = await readRecord(file).catch(() => undefined);
  if (replaced?.address === address) return;
  try {
    await rename(from, file);
  } catch (error) {
    const current = await readRecord(file).catch(() => undefined);
    if (current?.address !== address) throw error;
  }
  await forgetStoredCopy(replaced, store);
};

/** The user approved the pending key: it becomes the agent's key */
export const adoptPendingKey = (
  address: Address,
  file: string,
  store = KEY_FILE_ONLY,
) => adoptKeyFile(address, pendingKeyFile(file), file, store);

/** The main wallet approved the renewal's key: it becomes the agent's key */
export const adoptRenewalKey = (
  address: Address,
  file: string,
  store = KEY_FILE_ONLY,
) => adoptKeyFile(address, renewalKeyFile(file), file, store);

/** A renewal key Dreamcash won't approve: gone from its file and its store */
export const forgetRenewalKey = async (file: string, store = KEY_FILE_ONLY) => {
  const renewal = renewalKeyFile(file);
  const record = await readRecord(renewal).catch(() => undefined);
  await rm(renewal, { force: true });
  await forgetStoredCopy(record, store);
};
