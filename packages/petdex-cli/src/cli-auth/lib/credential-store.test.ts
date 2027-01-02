import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { ClerkCliAuth } from "../clerk-cli-auth";
import type { ClerkCliAuthError, CredentialStore } from "../types";
import {
  holderPidForTests,
  kernelLockArgs,
  lineDecoder,
  type LockedMutator,
  withCredentialLock,
} from "./credential-lock";
import {
  backendAuthorityPath,
  createCredentialStore,
  KeychainCredentialStore,
  readAuthorityFile,
  resolveKeychainModule,
  writeAuthorityFile,
} from "./credential-store";
import { withFileMutex } from "./file-mutex";

/**
 * The credential file's own contents, read without the store.
 *
 * Once the keychain owns a key, the file store refuses to read or write it at
 * all — which is the point — so a test that inspects the file has to look at the
 * file.
 */
async function fileValues(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as Record<
      string,
      string
    >;
  } catch {
    return {};
  }
}

const native = new Map<string, string>();
let readError: Error | undefined;
let writeError: Error | undefined;
let deleteError: Error | undefined;
/** Runs inside the keychain call, so a test can act while the section is open. */
let onKeyringCall: (() => void) | undefined;
/** Runs at the start of `setPassword`, before the native write. */
let onSetPassword: (() => void) | undefined;
mock.module("@napi-rs/keyring", () => ({
  Entry: class {
    constructor(
      _service: string,
      private account: string,
    ) {}
    getPassword() {
      onKeyringCall?.();
      if (readError) throw readError;
      return native.get(this.account) ?? null;
    }
    setPassword(value: string) {
      onSetPassword?.();
      if (writeError) throw writeError;
      native.set(this.account, value);
    }
    deletePassword() {
      if (deleteError) throw deleteError;
      return native.delete(this.account);
    }
  },
}));

let directory: string;
let filePath: string;
let store: CredentialStore;
let fallback: CredentialStore;
let warning: ReturnType<typeof spyOn>;
beforeEach(async () => {
  native.clear();
  readError = writeError = deleteError = undefined;
  onKeyringCall = undefined;
  onSetPassword = undefined;
  directory = await mkdtemp(join(tmpdir(), "petdex-keyring-test-"));
  filePath = join(directory, "credentials.json");
  store = createCredentialStore("keychain", {
    keychainInWorker: false,
    filePath,
    keychainService: "petdex-test",
  });
  fallback = createCredentialStore("file", { filePath });
  warning = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  warning.mockRestore();
  await rm(directory, { recursive: true, force: true });
});

const LOCK_MODULE = join(import.meta.dir, "credential-lock.ts");

/**
 * Hold the credential lock from a *real* second process.
 *
 * The lock is the kernel's, so nothing in this process can fake a holder: the
 * child runs a section of its own and reports readiness through a file, which is
 * what lets a test observe contention instead of guessing at it.
 */
async function startLockHolder(
  lockPath: string,
  holdMs: number,
): Promise<{ stop(signal?: "SIGKILL" | "SIGTERM"): Promise<void> }> {
  const script = join(directory, `holder-${crypto.randomUUID()}.ts`);
  const ready = `${script}.ready`;
  await writeFile(
    script,
    `
import { writeFileSync } from "node:fs";
import { withCredentialLock } from ${JSON.stringify(LOCK_MODULE)};

const [lockPath, holdMs, readyPath] = process.argv.slice(2);
await withCredentialLock({ lockPath }, async (assertOwned) => {
  writeFileSync(readyPath, "held");
  await Bun.sleep(Number(holdMs));
  await assertOwned();
});
`,
  );
  const child = Bun.spawn({
    cmd: [process.execPath, script, lockPath, String(holdMs), ready],
    cwd: directory,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const deadline = Date.now() + 10_000;
  while (!(await Bun.file(ready).exists())) {
    if (Date.now() > deadline) throw new Error("holder never took the lock");
    await Bun.sleep(10);
  }
  return {
    stop: async (signal = "SIGTERM") => {
      child.kill(signal);
      await child.exited;
    },
  };
}

test("native success reads the keychain and removes both copies", async () => {
  // The file copy predates the keychain session, which is how a stale one comes
  // to exist: an older build, or a run before the keychain was usable. Once the
  // keychain owns the key, this store will not let the file be written at all.
  await fallback.set("tokens", "old-file-token");
  await store.set("tokens", "native-token");
  expect(await store.get("tokens")).toBe("native-token");
  await store.delete("tokens");
  expect(native.size).toBe(0);
  expect(await fallback.get("tokens")).toBeNull();
});

test("a keychain that holds nothing does not read an older file copy", async () => {
  // The file is only consulted when the keyring cannot load at all. Once the
  // keyring is usable it is the authoritative backend, so a missing entry is
  // "signed out" — not "read whatever an older build left in the file", which is
  // how a reset keychain used to revive the previous account.
  await fallback.set("tokens", "file-token");
  expect(await store.get("tokens")).toBeNull();
  await store.delete("tokens");
  expect(await fallback.get("tokens")).toBeNull();
  expect(warning).not.toHaveBeenCalled();
});

test("a keychain read or write failure is reported, not answered from the file", async () => {
  readError = writeError = new Error("keychain locked");
  await expect(store.set("tokens", "new-token")).rejects.toMatchObject({
    code: "storage",
  });
  await fallback.set("tokens", "file-token");
  await expect(store.get("tokens")).rejects.toMatchObject({
    code: "storage",
  });
  // Nothing was committed anywhere: the failed write left the older copy in
  // place rather than committing a newer value beside it.
  expect(native.size).toBe(0);
  expect(await fallback.get("tokens")).toBe("file-token");
});

test("failed native deletion rejects after clearing the file copy", async () => {
  await fallback.set("tokens", "file-token");
  await store.set("tokens", "native-token");
  deleteError = new Error("keychain locked");
  await expect(store.delete("tokens")).rejects.toMatchObject({
    code: "storage",
    message: "Failed to delete keychain credential: keychain locked",
  });
  expect(native.get("default:tokens")).toBe("native-token");
  expect((await fileValues()).tokens).toBeUndefined();
});

test("logout reports native failure after clearing both file entries", async () => {
  await fallback.set("tokens", "file-token");
  await fallback.set("user", "file-user");
  deleteError = new Error("access denied");
  const auth = new ClerkCliAuth({
    clientId: "test-client",
    issuer: "https://auth.example.test",
    storage: store,
  });
  await expect(auth.logout()).rejects.toMatchObject({ code: "storage" });
  expect(await fallback.get("tokens")).toBeNull();
  expect(await fallback.get("user")).toBeNull();
});

test("logout waits for the second cleanup when the first one fails", async () => {
  let finishCleanup: () => void = () => {};
  const cleanupGate = new Promise<void>((resolve) => {
    finishCleanup = resolve;
  });
  let cleaned = false;
  const auth = new ClerkCliAuth({
    clientId: "test-client",
    issuer: "https://auth.example.test",
    storage: {
      get: async () => null,
      set: async () => {},
      delete: async (key) => {
        if (key === "tokens") throw new Error("access denied");
        await cleanupGate;
        cleaned = true;
      },
      replaceIfUnchanged: async () => false,
    },
  });
  let settled = false;
  const pending = auth.logout();
  void pending.catch(() => {
    settled = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  finishCleanup();
  await expect(pending).rejects.toMatchObject({ code: "storage" });
  expect(cleaned).toBe(true);
});

test("a keychain delete that cannot clear the fallback reports failure", async () => {
  // A delete that leaves a readable fallback copy behind is not a logout: the
  // file outlives it and a machine that later loses the keyring would sign in
  // as the old account again. The failure is reported instead of warned away,
  // and the keychain copy is left whole rather than half-clearing both stores.
  const blocked = join(directory, "blocked");
  await writeFile(blocked, "not a directory");
  const storeWithBrokenFallback = createCredentialStore("keychain", {
    keychainInWorker: false,
    filePath: join(blocked, "credentials.json"),
    keychainService: "petdex-test",
  });

  native.set("default:tokens", "native-token");
  await expect(storeWithBrokenFallback.delete("tokens")).rejects.toMatchObject({
    code: "storage",
  });
  expect(native.get("default:tokens")).toBe("native-token");
});

test("a write refuses to commit while an older file copy cannot be retired", async () => {
  // The write is the newer session. Committing it while the file still holds an
  // older one is exactly the state a later keychain miss would revive the older
  // account from, so the write stops instead.
  const blocked = join(directory, "blocked-write");
  await writeFile(blocked, "not a directory");
  const storeWithBrokenFallback = createCredentialStore("keychain", {
    keychainInWorker: false,
    filePath: join(blocked, "credentials.json"),
    keychainService: "petdex-test",
  });

  await expect(
    storeWithBrokenFallback.set("tokens", "native-token"),
  ).rejects.toMatchObject({ code: "storage" });
  expect(native.get("default:tokens")).toBeUndefined();
});

test("delete clears both copies and leaves nothing to read back", async () => {
  // The revival probe's core question: after a successful delete, no path
  // through `get` may still return the old credential — including when the
  // keychain never held the entry and the fallback was the only copy.
  await store.set("tokens", "native-token");
  await fallback.set("stale", "old-file-tokens");
  await store.delete("tokens");
  expect(native.get("default:tokens")).toBeUndefined();
  expect(await store.get("tokens")).toBeNull();

  // And when only the fallback holds the record: the keychain delete finds
  // nothing (`deletePassword()` false), the fallback delete removes the
  // only copy, and the read is empty.
  await fallback.set("tokens", "old-file-tokens");
  await store.delete("tokens");
  expect(await store.get("tokens")).toBeNull();
});

test("deleting a missing key does not create the credential file", async () => {
  await fallback.delete("tokens");
  expect(await stat(filePath).catch(() => null)).toBeNull();
});

test("a torn credential file is discarded, not kept as a second secret", async () => {
  await writeFile(filePath, '{ "tokens": { "tokens": { "accessTok');

  expect(await fallback.get("tokens")).toBeNull();
  // No `.corrupt-*` copy survives: a damaged record holds the same unencrypted
  // session secrets as a good one, so keeping it would leave a second copy of a
  // token on disk with no code path that ever removes it.
  const leftovers = (await readdir(directory)).filter(
    (name) => name !== "credentials.json" && !name.endsWith(".lock"),
  );
  expect(leftovers).toEqual([]);
  expect(await stat(filePath).catch(() => null)).toBeNull();
  expect(warning).toHaveBeenCalledTimes(1);

  await fallback.set("tokens", "fresh");
  expect(await fallback.get("tokens")).toBe("fresh");
  expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({
    tokens: "fresh",
  });
});

test("a damaged record never echoes the token and leaves no copy behind", async () => {
  // The file is a session someone could paste into a bug report, so nothing
  // that reaches the terminal may quote it: not the warning, not the error.
  const token = "tok-super-secret-value";
  await writeFile(
    filePath,
    `{"petdex-session": "{\\"v\\":2,\\"tokens\\":{\\"accessToken\\":\\"${token}\\\""`,
  );
  const messages: string[] = [];
  spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    messages.push(args.map(String).join(" "));
  });
  const auth = new ClerkCliAuth({
    clientId: "test-client",
    issuer: "https://auth.example.test",
    storage: createCredentialStore("file", { filePath }),
  });

  const failure = await auth.getAccessToken().then(
    () => null,
    (error: { code?: string; message?: string }) => error,
  );
  // The damaged file is discarded, so the command behaves as signed out rather
  // than failing every read — and it says so once.
  expect(failure).toBeNull();
  expect(messages.join("\n")).toContain("could not be read and was discarded");

  const printed = [failure?.message ?? "", ...messages].join("\n");
  expect(printed).not.toContain(token);
  // The unusable bytes are gone, and nothing was renamed aside to keep them.
  const names = (await readdir(directory)).filter(
    (name) => !name.endsWith(".lock"),
  );
  expect(names.filter((name) => name !== "credentials.json")).toEqual([]);
  expect(await stat(filePath).catch(() => null)).toBeNull();

  // A record that is valid JSON but not a session is reported, not swallowed.
  await writeFile(filePath, JSON.stringify({ "petdex-session": "{}" }));
  const shaped = await auth.getAccessToken().then(
    () => null,
    (error: { code?: string; message?: string }) => error,
  );
  expect(shaped?.code).toBe("storage");
  expect(shaped?.message ?? "").not.toContain(token);

  // The next sign-out clears what is there, without error.
  await auth.logout();
  expect(
    JSON.parse(await readFile(filePath, "utf8").catch(() => "{}")),
  ).toEqual({});
});

test("a write creates the credential file private and its directory private", async () => {
  const nested = join(directory, "private-home", ".config", "clerk-cli-auth");
  const credentials = join(nested, "default.json");
  const privateStore = createCredentialStore("file", { filePath: credentials });

  await privateStore.set("tokens", "secret");

  if (process.platform !== "win32") {
    expect((await stat(credentials)).mode & 0o777).toBe(0o600);
    expect((await stat(nested)).mode & 0o777).toBe(0o700);
  }
});

test("a credential directory shared with the group is narrowed on write", async () => {
  const shared = join(directory, "shared");
  await mkdir(shared, { recursive: true, mode: 0o755 });
  await chmod(shared, 0o755);
  const credentials = join(shared, "default.json");
  const privateStore = createCredentialStore("file", { filePath: credentials });

  await privateStore.set("tokens", "secret");

  if (process.platform !== "win32") {
    expect((await stat(shared)).mode & 0o777).toBe(0o700);
    expect((await stat(credentials)).mode & 0o777).toBe(0o600);
  }
});

test("logout after a discarded record leaves nothing to read", async () => {
  await writeFile(filePath, "\u0000\u0001 not json");
  const auth = new ClerkCliAuth({
    clientId: "test-client",
    issuer: "https://auth.example.test",
    storage: createCredentialStore("file", { filePath }),
  });

  await auth.logout();

  expect(await stat(filePath).catch(() => null)).toBeNull();
  expect(
    (await readdir(directory)).filter((name) => name.includes("corrupt")),
  ).toEqual([]);
});

test("writes go through a temporary file and leave no debris", async () => {
  await fallback.set("tokens", "value");
  const names = await readdir(directory);
  // The lock file is the kernel lock's target and stays: its existence is not
  // the lock. No temporary write may survive.
  expect(names.sort()).toEqual(["credentials.json", "credentials.json.lock"]);
  expect(names.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  expect((await stat(filePath)).mode & 0o777).toBe(0o600);
});

describe("kernel lock", () => {
  const lockPath = () => `${filePath}.lock`;
  test("a write waits while another process holds the lock, then proceeds", async () => {
    const holder = await startLockHolder(lockPath(), 400);
    try {
      const writer = createCredentialStore("file", {
        filePath,
        lockTimeoutMs: 5_000,
      });
      const started = Date.now();
      await writer.set("tokens", "after-holder");
      // It queued behind the holder instead of landing mid-section.
      expect(Date.now() - started).toBeGreaterThanOrEqual(200);
      expect(await fallback.get("tokens")).toBe("after-holder");
    } finally {
      await holder.stop();
    }
  });

  test("a held lock makes the write fail instead of writing unlocked", async () => {
    await fallback.set("tokens", "kept");
    const holder = await startLockHolder(lockPath(), 3_000);
    try {
      const impatient = createCredentialStore("file", {
        filePath,
        lockTimeoutMs: 100,
      });
      await expect(impatient.set("tokens", "clobbered")).rejects.toMatchObject({
        code: "storage",
        message: expect.stringContaining("busy"),
      });
      expect(await fallback.get("tokens")).toBe("kept");
    } finally {
      await holder.stop();
    }
  });

  test("a holder killed with SIGKILL releases the lock immediately", async () => {
    // This is what the kernel lock buys: a dead holder leaves nothing to detect.
    // No stale threshold to wait out, no pid to trust, no lock file to delete.
    const holder = await startLockHolder(lockPath(), 10_000);
    const waiter = createCredentialStore("file", {
      filePath,
      lockTimeoutMs: 200,
    });
    await expect(waiter.set("tokens", "blocked")).rejects.toMatchObject({
      code: "storage",
    });

    await holder.stop("SIGKILL");

    const started = Date.now();
    const after = createCredentialStore("file", { filePath, lockTimeoutMs: 5_000 });
    await after.set("tokens", "after-sigkill");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await fallback.get("tokens")).toBe("after-sigkill");
  }, 15_000);

  test("a lock file left behind is not a lock", async () => {
    // A crash used to leave a lock file that had to be judged stale. With the
    // kernel lock the file is only a target: its contents mean nothing, so a
    // leftover one from any process — dead or alive — blocks nobody.
    await writeFile(lockPath(), `${process.pid}:leftover\n`);
    await fallback.set("tokens", "not-blocked");
    expect(await fallback.get("tokens")).toBe("not-blocked");
  });

  test("the lock is released when the operation throws inside it", async () => {
    // A directory where the credential file belongs: the lock is taken, the
    // read inside the section throws. The `finally` release is what keeps a
    // later command from waiting on a section that already ended.
    const taken = join(directory, "credentials-as-directory.json");
    await mkdir(taken);
    const broken = createCredentialStore("file", {
      filePath: taken,
      lockTimeoutMs: 1_000,
    });
    await expect(broken.set("tokens", "x")).rejects.toMatchObject({
      code: "storage",
    });

    // And the next writer is not wedged by it.
    const writer = createCredentialStore("file", {
      filePath,
      lockTimeoutMs: 1_000,
    });
    await writer.set("tokens", "y");
    expect(await fallback.get("tokens")).toBe("y");
  });

  test("a lock that cannot be created fails the write instead of degrading", async () => {
    // There is no unlocked fallback: an unusable lock means the write is
    // refused and reported, not committed without the lock.
    const blocked = join(directory, "blocked");
    await writeFile(blocked, "not a directory");
    const unatomic = createCredentialStore("file", {
      filePath,
      lockPath: join(blocked, "credentials.json.lock"),
      lockTimeoutMs: 500,
    });
    const failure = await unatomic.set("tokens", "x").then(
      () => null,
      (error: unknown) => error as Error,
    );
    expect(failure).not.toBeNull();
    expect((failure as ClerkCliAuthError).code).toBe("storage");
    expect((failure as Error).message).toContain("create lock");
    expect(await fallback.get("tokens")).toBeNull();
  });

  test("deleting under the lock does not leave the key visible", async () => {
    const a = createCredentialStore("file", { filePath });
    await a.set("tokens", "value");
    await a.delete("tokens");
    expect(await a.get("tokens")).toBeNull();
  });

  test("a killed holder cannot overwrite a successor's commit", async () => {
    // The lock owner is the process that renames. Killing it is what makes the
    // old writer harmless: it has no process left to rename with, so a successor
    // that takes the lock afterwards keeps its bytes. A design where the parent
    // renames would land the stale value here.
    await fallback.set("tokens", "v1");
    const store = createCredentialStore("file", { filePath }) as unknown as {
      withLock<T>(
        operation: (mutator: LockedMutator) => Promise<T>,
      ): Promise<T>;
      writeAll(
        values: Record<string, string>,
        mutator: LockedMutator,
      ): Promise<void>;
    };

    const script = join(directory, `successor-${crypto.randomUUID()}.ts`);
    await writeFile(
      script,
      `
import { createCredentialStore } from ${JSON.stringify(join(import.meta.dir, "credential-store.ts"))};

const [filePath] = process.argv.slice(2);
await createCredentialStore("file", { filePath }).set("tokens", "v2");
`,
    );

    await store.withLock(async (mutator) => {
      const holderPid = holderPidForTests();
      expect(holderPid).not.toBeNull();
      process.kill(holderPid as number, "SIGKILL");
      await Bun.sleep(50);

      // A second process takes the lock and commits a newer value.
      const successor = Bun.spawn({
        cmd: [process.execPath, script, filePath],
        cwd: directory,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      const timer = setTimeout(() => successor.kill("SIGKILL"), 15_000);
      const exitCode = await successor.exited;
      clearTimeout(timer);
      expect(exitCode).toBe(0);

      // The old writer cannot commit: its lock owner is gone.
      await expect(mutator.assertOwned()).rejects.toMatchObject({
        code: "storage",
        message: expect.stringContaining("exited"),
      });
      await expect(
        store.writeAll({ tokens: "stale" }, mutator),
      ).rejects.toMatchObject({ code: "storage" });
    });

    // The successor's value survives intact.
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({
      tokens: "v2",
    });
  }, 30_000);
});

describe("lock argv", () => {
  test("Linux flock runs the worker itself, never a wrapper", () => {
    // `flock` forks unless told not to, and then the pid this process spawned is
    // a wrapper: killing it can leave the real worker — and the lock — alive.
    const args = kernelLockArgs("flock", "/tmp/creds.lock", 5);
    expect(args).toContain("--no-fork");
    expect(args.slice(-3)).toEqual([process.execPath, "-e", expect.any(String)]);
    expect(args[args.length - 1]).toContain("READY");
    // `lockf` has no forking mode to begin with.
    const lockf = kernelLockArgs("lockf", "/tmp/creds.lock", 5);
    expect(lockf).not.toContain("--no-fork");
    expect(lockf.slice(0, 4)).toEqual(["-k", "-s", "-t", "5"]);
  });
});

describe("authority namespaces", () => {
  test("two environments in one directory do not share a marker", async () => {
    const defaultFile = join(directory, "default.json");
    const workFile = join(directory, "work.json");
    expect(backendAuthorityPath(defaultFile)).not.toBe(
      backendAuthorityPath(workFile),
    );

    const work = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath: defaultFile,
      keychainService: "petdex-test",
    });
    await work.set("petdex-session", "kc-default");

    // A different environment's file session stays a file session: its own
    // marker is empty, so the keychain owner of `default.json` cannot make it
    // unreadable — or be overwritten by it.
    const other = createCredentialStore("file", { filePath: workFile });
    await other.set("petdex-session", "file-work");
    expect(await other.get("petdex-session")).toBe("file-work");

    const owners = (await readAuthorityFile(backendAuthorityPath(defaultFile)))
      .owners;
    expect(owners["petdex-session"]).toBe("keychain");
    expect(
      (await readAuthorityFile(backendAuthorityPath(workFile))).owners,
    ).toEqual({});
  });
});

describe("authority write ordering", () => {
  const recording = () => {
    const calls: string[] = [];
    const mutator: LockedMutator = {
      rename: async (from, to) => {
        calls.push(`rename ${basename(String(to))}`);
      },
      unlink: async () => {
        calls.push("unlink");
      },
      fsyncDir: async () => {
        calls.push("fsyncDir");
      },
      assertOwned: async () => {},
    };
    return { calls, mutator };
  };

  test("the marker is renamed and fsynced as one durable step", async () => {
    // The rename makes the marker visible; the directory fsync is what makes it
    // survive a crash. Both finish before the caller can touch the keychain.
    const path = join(directory, "marker.json");
    const { calls, mutator } = recording();

    await writeAuthorityFile(path, { owners: { tokens: "keychain" } }, mutator);

    expect(calls).toEqual(["rename marker.json", "fsyncDir"]);
  });

  test("clearing the marker removes it without a rename", async () => {
    const { calls, mutator } = recording();
    await writeAuthorityFile(
      join(directory, "marker.json"),
      { owners: {} },
      mutator,
    );
    expect(calls).toEqual(["unlink"]);
  });
});

describe("worker decoding", () => {
  test("a multi-byte character split across chunks survives", () => {
    // A pipe delivers bytes, not characters: the value in a request (or a reply)
    // can have one character split across two reads, and decoding each chunk on
    // its own would turn it into replacement characters.
    const line = JSON.stringify({ op: "keychain", value: "señal 🚀" });
    const bytes = Buffer.from(`${line}\n`, "utf8");
    const split = bytes.indexOf(Buffer.from("🚀")) + 2;
    expect(split).toBeGreaterThan(0);

    const seen: string[] = [];
    const decode = lineDecoder((value) => seen.push(value));
    decode(bytes.subarray(0, split));
    decode(bytes.subarray(split));

    expect(seen).toEqual([line]);
    expect(JSON.parse(seen[0]).value).toBe("señal 🚀");
  });

  test("the worker decodes a request split inside a multi-byte character", async () => {
    const tool =
      process.platform === "darwin"
        ? { kind: "lockf" as const, path: "/usr/bin/lockf" }
        : process.platform === "linux"
          ? { kind: "flock" as const, path: "/usr/bin/flock" }
          : null;
    if (!tool || !existsSync(tool.path)) return;

    const modulePath = join(directory, "split-keyring.cjs");
    const storePath = join(directory, "split-keyring.json");
    await writeFile(
      modulePath,
      `
const fs = require("node:fs");
const storePath = ${JSON.stringify(storePath)};
class Entry {
  constructor(service, account) {
    this.key = service + ":" + account;
  }
  getPassword() {
    const entries = JSON.parse(fs.readFileSync(storePath, "utf8"));
    return entries[this.key] ?? null;
  }
  setPassword(value) {
    const entries = JSON.parse(fs.readFileSync(storePath, "utf8"));
    entries[this.key] = value;
    fs.writeFileSync(storePath, JSON.stringify(entries));
  }
  deletePassword() {
    return false;
  }
}
module.exports = { Entry };
`,
    );
    await writeFile(storePath, "{}");

    const lockPath = join(directory, "split.lock");
    const child = spawn(tool.path, kernelLockArgs(tool.kind, lockPath, 5), {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const replies: string[] = [];
    let workerReady = false;
    const decode = lineDecoder((line) => {
      const text = line.trim();
      if (!text) return;
      if (text === "READY") {
        workerReady = true;
        return;
      }
      replies.push(text);
    });
    child.stdout?.on("data", decode);

    // Wait for the worker to hold the lock.
    const deadline = Date.now() + 10_000;
    while (!workerReady && Date.now() < deadline) await Bun.sleep(10);
    expect(workerReady).toBe(true);

    const value = "ñandú 🚀 señal";
    const request = Buffer.from(
      `${JSON.stringify({
        op: "keychain",
        action: "set",
        module: modulePath,
        service: "svc",
        account: "acct",
        value,
      })}\n`,
      "utf8",
    );
    const splitAt = request.indexOf(Buffer.from("🚀")) + 1;
    child.stdin.write(request.subarray(0, splitAt));
    await Bun.sleep(20);
    child.stdin.write(request.subarray(splitAt));
    child.stdin.write(
      `${JSON.stringify({
        op: "keychain",
        action: "get",
        module: modulePath,
        service: "svc",
        account: "acct",
      })}\n${JSON.stringify({ op: "quit" })}\n`,
    );
    child.stdin?.end();
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));

    const stored = JSON.parse(await readFile(storePath, "utf8")) as Record<
      string,
      string
    >;
    expect(stored["svc:acct"]).toBe(value);
    const got = replies
      .map((line) => JSON.parse(line) as { value?: string | null })
      .find((reply) => reply.value === value);
    expect(got).toBeDefined();
  }, 30_000);
});

describe("worker failure handling", () => {
  const fakeModule = async (name: string, body: string): Promise<string> => {
    const path = join(directory, name);
    await writeFile(path, body);
    return path;
  };

  test("a request that times out kills the worker and poisons the section", async () => {
    // A worker that stopped answering may still have the mutation queued, and a
    // late reply would settle whichever request waits next. Killing it is the
    // only way to be sure the mutation cannot run after this process moved on.
    const modulePath = await fakeModule(
      "hanging-keyring.cjs",
      `
class Entry {
  constructor() {}
  getPassword() {
    while (Date.now() < Date.parse("2999-01-01")) {}
    return null;
  }
  setPassword() {}
  deletePassword() {
    return false;
  }
}
module.exports = { Entry };
`,
    );

    const lockPath = join(directory, "hanging.lock");
    await withCredentialLock(
      { lockPath, keychainModulePath: modulePath, mutationTimeoutMs: 150 },
      async (mutator) => {
        const holderPid = holderPidForTests();
        expect(holderPid).not.toBeNull();

        await expect(mutator.keychain?.get("svc", "acct")).rejects.toMatchObject(
          { name: "CredentialLockLostError" },
        );
        // The section is dead: no second request is attempted, so no late reply
        // can be matched to it.
        await expect(mutator.keychain?.get("svc", "acct")).rejects.toMatchObject(
          { name: "CredentialLockLostError" },
        );
        await expect(mutator.assertOwned()).rejects.toMatchObject({
          name: "CredentialLockLostError",
        });

        await Bun.sleep(100);
        expect(() => process.kill(holderPid as number, 0)).toThrow();
      },
    );
  }, 30_000);

  test("an ambiguous write failure keeps the claim and the previous file copy", async () => {
    // The worker dies inside the native write, so the value may or may not have
    // landed. Rolling the claim back would tell the next keychain-less process
    // that nothing owns the session, and it would read the older copy.
    const modulePath = await fakeModule(
      "dying-keyring.cjs",
      `
const fs = require("node:fs");
class Entry {
  constructor(service, account) {
    this.key = service + ":" + account;
  }
  getPassword() {
    return null;
  }
  setPassword() {
    process.kill(process.pid, "SIGKILL");
  }
  deletePassword() {
    return false;
  }
}
module.exports = { Entry };
`,
    );

    await fallback.set("petdex-session", "previous-file-session");
    const store = createCredentialStore("keychain", {
      keychainInWorker: true,
      keychainModulePath: modulePath,
      filePath,
      keychainService: "petdex-test",
    });

    await expect(
      store.set("petdex-session", "kc-value"),
    ).rejects.toMatchObject({ code: "storage" });

    // The claim survives, so a process without the module fails closed instead
    // of answering from the older copy...
    const marker = (await readAuthorityFile(backendAuthorityPath(filePath)))
      .owners;
    expect(marker["petdex-session"]).toBe("keychain");
    // ...which is still there, because nothing confirmed a newer value.
    expect((await fileValues())["petdex-session"]).toBe(
      "previous-file-session",
    );
    const withoutKeychain = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath,
      keychainService: "petdex-test",
    }) as unknown as { keyringPromise: Promise<null> };
    withoutKeychain.keyringPromise = Promise.resolve(null);
    await expect(
      (withoutKeychain as unknown as CredentialStore).get("petdex-session"),
    ).rejects.toMatchObject({ code: "storage" });
  }, 30_000);
});

describe("worker keychain operations", () => {
  test("get, set and delete run inside the lock owner", async () => {
    // A stand-in for the native module: it records the value it was given and
    // the argv it was loaded with, so the test can prove the secret travelled
    // over the pipe and not through the process's argument list.
    const modulePath = join(directory, "fake-keyring.cjs");
    const storePath = join(directory, "fake-keyring.json");
    await writeFile(
      modulePath,
      `
const fs = require("node:fs");
const storePath = ${JSON.stringify(storePath)};

const read = () => {
  try {
    return JSON.parse(fs.readFileSync(storePath, "utf8"));
  } catch {
    return {};
  }
};
const write = (value) => fs.writeFileSync(storePath, JSON.stringify(value));

class Entry {
  constructor(service, account) {
    this.key = service + ":" + account;
  }
  getPassword() {
    const entries = read();
    return Object.prototype.hasOwnProperty.call(entries, this.key)
      ? entries[this.key]
      : null;
  }
  setPassword(value) {
    const entries = read();
    entries[this.key] = value;
    entries.__argv = process.argv.join(" ");
    write(entries);
  }
  deletePassword() {
    const entries = read();
    if (!Object.prototype.hasOwnProperty.call(entries, this.key)) return false;
    delete entries[this.key];
    write(entries);
    return true;
  }
}

module.exports = { Entry };
`,
    );

    const lockPath = join(directory, "worker-keychain.lock");
    await withCredentialLock(
      { lockPath, keychainModulePath: modulePath },
      async (mutator) => {
        expect(mutator.keychain).toBeDefined();
        const keychain = mutator.keychain as NonNullable<
          LockedMutator["keychain"]
        >;
        expect(await keychain.get("svc", "acct")).toBeNull();
        await keychain.set("svc", "acct", "secret-value");
        expect(await keychain.get("svc", "acct")).toBe("secret-value");
        expect(await keychain.delete("svc", "acct")).toBe(true);
        expect(await keychain.delete("svc", "acct")).toBe(false);
        expect(await keychain.get("svc", "acct")).toBeNull();
      },
    );

    const state = JSON.parse(await readFile(storePath, "utf8")) as Record<
      string,
      string
    >;
    expect(state.__argv).toBeDefined();
    // The secret never reached the process's arguments.
    expect(state.__argv).not.toContain("secret-value");
  }, 30_000);

  test("a real install outside node_modules is not used", () => {
    // Bun resolves bare specifiers on demand from its own cache; that is not a
    // dependency of this project, and a keychain session must not be routed to a
    // module nobody installed.
    const resolved = resolveKeychainModule();
    if (resolved !== null) expect(resolved).toContain("node_modules");
  });
});

describe.skipIf(process.platform !== "win32")("Windows credential locking", () => {
  test("credential writes fail closed instead of running a userspace lock", async () => {
    // Windows has neither `lockf` nor `flock`, and Node exposes no advisory
    // lock, so this build refuses rather than take a lock nothing else honours.
    // A cooperative lock would let a rename race another process's — the exact
    // bug the lock exists to prevent.
    await expect(
      createCredentialStore("file", { filePath }).set("tokens", "value"),
    ).rejects.toMatchObject({
      name: "CredentialLockUnavailableError",
    });
    expect(await stat(filePath).catch(() => null)).toBeNull();
  });
});

describe("logout after a failed delete", () => {
  test("a failed logout leaves the records whole and says what failed", async () => {
    // Fallback-first ordering: the file copy goes first, so a keychain
    // failure leaves the keychain entry as the only copy — a complete old
    // record, never a half-delete. The invariant is that `get()` and the
    // reported outcome agree: the command is told the logout failed, and
    // the account it still acts as is one intact record, not a mix.
    const tokens = JSON.stringify({ accessToken: "native-token" });
    await fallback.set("tokens", "file-token");
    await store.set("tokens", tokens);
    deleteError = new Error("keychain locked");
    const auth = new ClerkCliAuth({
      clientId: "test-client",
      issuer: "https://auth.example.test",
      storage: store,
    });
    await expect(auth.logout()).rejects.toMatchObject({
      code: "storage",
      message: "Failed to delete keychain credential: keychain locked",
    });
    expect((await fileValues()).tokens).toBeUndefined();
    // The surviving copy is the intact keychain record, and the error says
    // so; the fallback cannot come back to life behind a later delete.
    expect(native.get("default:tokens")).toBe(tokens);
    expect(await store.get("tokens")).toBe(tokens);
  });

  test("a failed fallback delete aborts before the keychain is touched", async () => {
    // The other branch: the first step fails, so nothing else is attempted.
    // The pair stays exactly as it was — coherent, and reported as a failure.
    const blocked = join(directory, "blocked-logout");
    await writeFile(blocked, "not a directory");
    const halfBroken = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath: join(blocked, "credentials.json"),
      keychainService: "petdex-test",
    });
    native.set("default:tokens", "native-token");
    await expect(halfBroken.delete("tokens")).rejects.toMatchObject({
      code: "storage",
    });
    expect(native.get("default:tokens")).toBe("native-token");
    expect(await halfBroken.get("tokens")).toBe("native-token");
  });
});

describe("keychain write leaves no revivable fallback copy", () => {
  test("a later keychain miss does not resurrect an older file token", async () => {
    // A keychain-less run (locked keychain, npx without the native package)
    // stores the token in the file. The keychain works again and a new
    // login writes there. The old file copy is now a previous account's
    // token waiting for the keychain entry to disappear.
    await fallback.set("tokens", "old-file-token");
    await store.set("tokens", "native-token");
    expect(await store.get("tokens")).toBe("native-token");

    // The keychain entry vanishes: OS migration, keychain reset, the item
    // deleted in Keychain Access, a locked login keychain.
    native.delete("default:tokens");
    expect(await store.get("tokens")).toBeNull();
  });
});

describe("guarded write (replaceIfUnchanged)", () => {
  test("memory: the compare is exact", async () => {
    const memory = createCredentialStore("memory");
    expect(await memory.replaceIfUnchanged("tokens", null, "A")).toBe(true);
    expect(await memory.replaceIfUnchanged("tokens", "A", "B")).toBe(true);
    expect(await memory.replaceIfUnchanged("tokens", "A", "C")).toBe(false);
    expect(await memory.get("tokens")).toBe("B");
  });

  test("file: a guarded write lands only while the record is the one that was read", async () => {
    // The refresh scenario in miniature: a reader takes a snapshot of the
    // record, a login replaces it, and the reader's write-back arrives late.
    // The bytes it was computed from are gone, so it must be dropped — with
    // the other key left exactly as the login wrote it.
    const reader = createCredentialStore("file", { filePath });
    const login = createCredentialStore("file", { filePath });
    await reader.set("tokens", JSON.stringify({ accessToken: "A" }));
    const raw = (await reader.get("tokens")) as string;

    await login.set("tokens", JSON.stringify({ accessToken: "B" }));
    await login.set("user", JSON.stringify({ sub: "user_B" }));

    const written = await reader.replaceIfUnchanged(
      "tokens",
      raw,
      JSON.stringify({ accessToken: "A-refreshed" }),
    );
    expect(written).toBe(false);
    expect(JSON.parse((await reader.get("tokens")) as string)).toEqual({
      accessToken: "B",
    });
    // A refusal is not a partial write: the whole file is untouched.
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({
      tokens: JSON.stringify({ accessToken: "B" }),
      user: JSON.stringify({ sub: "user_B" }),
    });
    expect(
      (await readdir(directory)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
  });

  test("file: a matching compare writes and leaves no temporary file", async () => {
    const store1 = createCredentialStore("file", { filePath });
    await store1.set("tokens", "A");
    const raw = (await store1.get("tokens")) as string;
    expect(await store1.replaceIfUnchanged("tokens", raw, "B")).toBe(true);
    expect(await store1.get("tokens")).toBe("B");
    expect(
      (await readdir(directory)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
  });

  test("file: the compare happens after the lock is won, not before", async () => {
    // The ordering is the guarantee: read-compare-write must all be inside
    // one lock section. Here the guarded write starts while the lock is held
    // by a live holder; the "holder" then commits B and releases. An
    // implementation that read A before blocking would now clobber B on the
    // way through. This one reads after winning the lock and refuses.
    const store1 = createCredentialStore("file", {
      filePath,
      lockTimeoutMs: 5_000,
    });
    await store1.set("tokens", "A");

    // Another process holds the lock; a writer that is not honouring the lock
    // replaces the record while this compare is queued.
    const holder = await startLockHolder(`${filePath}.lock`, 400);
    try {
      const guarded = store1.replaceIfUnchanged("tokens", "A", "refreshed");
      await Bun.sleep(100);
      await writeFile(filePath, JSON.stringify({ tokens: "B" }));
      expect(await guarded).toBe(false);
    } finally {
      await holder.stop();
    }
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({
      tokens: "B",
    });
  });

  test("file: a refused compare writes nothing at all", async () => {
    // No key to compare against, so nothing is created — a guarded write
    // must not turn into a plain write when its expectation is stale.
    expect(await fallback.replaceIfUnchanged("tokens", "A", "B")).toBe(false);
    expect(await stat(filePath).catch(() => null)).toBeNull();
  });

  test("file: an expected-absent compare writes only while the key is absent", async () => {
    expect(await fallback.replaceIfUnchanged("tokens", null, "fresh")).toBe(
      true,
    );
    expect(await fallback.get("tokens")).toBe("fresh");
    expect(await fallback.replaceIfUnchanged("tokens", null, "again")).toBe(
      false,
    );
    expect(await fallback.get("tokens")).toBe("fresh");
  });

  test("file: a torn record is discarded and the compare refuses", async () => {
    // A file nobody can parse yields no record to compare against, so the
    // guarded write refuses instead of replacing it with a value computed from
    // bytes that were never readable. The damaged file itself goes away: it
    // holds the same secrets a good one does.
    await writeFile(filePath, '{"tokens": "{\\"accessToken');
    expect(await fallback.replaceIfUnchanged("tokens", "stale", "B")).toBe(
      false,
    );
    expect(await stat(filePath).catch(() => null)).toBeNull();
    expect(
      (await readdir(directory)).filter((name) => name.includes("corrupt")),
    ).toEqual([]);
  });

  test("keychain: the compare is against the native record", async () => {
    await store.set("tokens", "A");
    expect(await store.replaceIfUnchanged("tokens", "A", "B")).toBe(true);
    expect(native.get("default:tokens")).toBe("B");
    // The stale expectation is refused and the newer value survives.
    expect(await store.replaceIfUnchanged("tokens", "A", "C")).toBe(false);
    expect(native.get("default:tokens")).toBe("B");
    expect(await store.get("tokens")).toBe("B");
  });

  test("keychain: a guarded write clears the older file copy like set does", async () => {
    await fallback.set("tokens", "old-file-copy");
    await store.set("tokens", "A");
    expect(await store.replaceIfUnchanged("tokens", "A", "B")).toBe(true);
    expect(native.get("default:tokens")).toBe("B");
    // A leftover older copy is what came back after a keychain reset, so the
    // guarded write retires it exactly like `set` does.
    expect((await fileValues()).tokens).toBeUndefined();
  });

  test("keychain: the guard is compared against the native record as well", async () => {
    // `whoami` pairs the profile with the token record it was fetched from.
    // On the keychain the guard read must be native too, or a profile write
    // conditioned on a token that changed is allowed through.
    await store.set("tokens", "A");
    await store.set("user", "U");
    expect(
      await store.replaceIfUnchanged("user", "U", "U2", {
        key: "tokens",
        expected: "A",
      }),
    ).toBe(true);
    expect(native.get("default:user")).toBe("U2");

    // The key to write still matches; only the guard is stale. Nothing may
    // be written — a refusal is not a partial write.
    expect(
      await store.replaceIfUnchanged("user", "U2", "U3", {
        key: "tokens",
        expected: "stale",
      }),
    ).toBe(false);
    expect(native.get("default:user")).toBe("U2");
  });

  test("keychain: an unreadable keychain reports the compare instead of using the file", async () => {
    // A keychain that is present but failing is not the degraded mode: the file
    // is only consulted when the keyring cannot load. Answering the compare from
    // a stale file here would be the same revival in a quieter form.
    await fallback.set("tokens", "A");
    readError = new Error("keychain locked");
    await expect(
      store.replaceIfUnchanged("tokens", "A", "B"),
    ).rejects.toMatchObject({ code: "storage" });
    // The previous file copy survives a failed keychain write: it is the only
    // copy a process without the module could read, and the keychain does not
    // have a newer one either.
    expect(await fallback.get("tokens")).toBe("A");
    expect(native.get("default:tokens")).toBeUndefined();
  });
});

describe("the write timeout covers the wait, not just the lock file", () => {
  const lockPath = () => `${filePath}.lock`;

  test("a write queued behind another operation still honours its own timeout", async () => {
    // The process-local mutex is entered before the lock deadline, so a second
    // store could wait in RAM forever while promising its caller
    // `lockTimeoutMs`. A real holder keeps the first store in its own (long)
    // wait; the second must still give up on its 60 ms rather than inherit the
    // first one's budget.
    const holder = await startLockHolder(lockPath(), 2_000);
    const options = { filePath, lockPath: lockPath() };
    const patient = createCredentialStore("file", {
      ...options,
      lockTimeoutMs: 5_000,
    });
    const impatient = createCredentialStore("file", {
      ...options,
      lockTimeoutMs: 60,
    });

    const patientWrite = patient.set("a", "1").then(
      () => ({ ok: true as const }),
      (error: Error) => ({ ok: false as const, message: error.message }),
    );
    const impatientWrite = impatient.set("b", "2").then(
      () => ({ ok: true as const }),
      (error: Error) => ({ ok: false as const, message: error.message }),
    );

    // Settles on its own: the external lock is never released before this.
    const refused = await impatientWrite;
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.message).toContain("busy");
      expect(refused.message).toContain("60ms");
    }

    await holder.stop();
    expect(await patientWrite).toEqual({ ok: true });
    // The impatient write never ran: no second key was written.
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ a: "1" });
  });
});

describe("guarded writes in the production stores", () => {
  const PROFILE = JSON.stringify({ sub: "user_A", email: "a@example.test" });

  test("file: a stale guard refuses the write and leaves the file untouched", async () => {
    // `whoami` conditions the profile write on the token record the profile
    // was fetched with. The tracking tests use their own map-backed store, so
    // only this one executes the file store's guard.
    await writeFile(filePath, JSON.stringify({ tokens: "tok-A" }));
    expect(
      await fallback.replaceIfUnchanged("user", null, PROFILE, {
        key: "tokens",
        expected: "tok-A",
      }),
    ).toBe(true);
    expect(JSON.parse(await readFile(filePath, "utf8")).user).toBe(PROFILE);

    // A login replaced the token record: the profile fetched from the old one
    // must not be paired with it. The write goes through the store so the
    // profile stays where it is — only the guard can refuse what follows.
    await fallback.set("tokens", "tok-B");
    const applied = await fallback.replaceIfUnchanged(
      "user",
      PROFILE,
      JSON.stringify({ sub: "user_B" }),
      { key: "tokens", expected: "tok-A" },
    );
    expect(applied).toBe(false);
    // A refusal writes nothing at all, not even the key it compared.
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({
      tokens: "tok-B",
      user: PROFILE,
    });
  });

  test("memory: a stale guard refuses the write", async () => {
    const memory = createCredentialStore("memory");
    await memory.set("tokens", "tok-A");
    expect(
      await memory.replaceIfUnchanged("user", null, PROFILE, {
        key: "tokens",
        expected: "tok-A",
      }),
    ).toBe(true);

    await memory.set("tokens", "tok-B");
    // The target key is absent again, so only the guard can refuse this.
    await memory.delete("user");
    expect(
      await memory.replaceIfUnchanged("user", null, PROFILE, {
        key: "tokens",
        expected: "tok-A",
      }),
    ).toBe(false);
    expect(await memory.get("user")).toBeNull();
  });
});

describe("every write takes the process-local mutex", () => {
  test("a write cannot land while a repairing reader holds the mutex", async () => {
    // A reader that moves a torn file aside takes the mutex, re-reads inside
    // it and then renames. If a writer did not queue behind the same mutex,
    // it could commit between that re-read and the rename, and the reader
    // would move the brand-new credential away. Holding the mutex directly is
    // the deterministic version of that interleaving.
    const store = createCredentialStore("file", { filePath });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding: () => void = () => {};
    const holdingStarted = new Promise<void>((resolve) => {
      holding = resolve;
    });

    const holder = withFileMutex(`${filePath}.lock`, async () => {
      holding();
      await gate;
    });
    await holdingStarted;

    let written = false;
    const write = store.set("tokens", "fresh").then(() => {
      written = true;
    });
    await Bun.sleep(100);
    expect(written).toBe(false);
    expect(await stat(filePath).catch(() => null)).toBeNull();

    release();
    await holder;
    await write;
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({
      tokens: "fresh",
    });
  });

  test("a waiter that timed out leaves the queue in place for the next caller", async () => {
    // A caller queued with a deadline gives up without ever running its
    // operation. Its queue entry had replaced the holder's in the map, and
    // deleting that entry would leave the map empty while the holder is still
    // inside its section: the next caller would take `Promise.resolve()` and
    // run beside it. The timed-out call must put the displaced entry back.
    const key = `${filePath}.lock`;
    let inside = 0;
    let maxInside = 0;
    let releaseHolder: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let holding: () => void = () => {};
    const holdingStarted = new Promise<void>((resolve) => {
      holding = resolve;
    });

    const holder = withFileMutex(key, async () => {
      inside++;
      maxInside = Math.max(maxInside, inside);
      holding();
      await gate;
      inside--;
    });
    await holdingStarted;

    const queued = withFileMutex(
      key,
      async () => {
        inside++;
        maxInside = Math.max(maxInside, inside);
        inside--;
      },
      40,
    );
    await expect(queued).rejects.toMatchObject({
      name: "FileMutexTimeoutError",
    });

    // Arrives after the timed-out waiter is gone; the holder is still in.
    let thirdRan = false;
    const third = withFileMutex(key, async () => {
      inside++;
      maxInside = Math.max(maxInside, inside);
      thirdRan = true;
      inside--;
    });
    await Bun.sleep(100);
    expect(thirdRan).toBe(false);
    expect(maxInside).toBe(1);

    releaseHolder();
    await holder;
    await third;
    expect(thirdRan).toBe(true);
    expect(maxInside).toBe(1);
  });

  test("a repairing reader stays out after a queued write timed out", async () => {
    // The same defect through the store. A write queued behind a holder
    // times out and must not take the mutex entry with it: a reader that
    // finds a torn file re-enters the same mutex to move it, and if the map
    // is empty it lands inside the holder's section and renames the file.
    await writeFile(filePath, "{torn-record");

    let releaseHolder: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let holding: () => void = () => {};
    const holdingStarted = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const holder = withFileMutex(`${filePath}.lock`, async () => {
      holding();
      await gate;
    });
    await holdingStarted;

    const impatient = createCredentialStore("file", {
      filePath,
      lockTimeoutMs: 40,
    });
    const failure = await impatient.set("tokens", "would-be-write").then(
      () => null,
      (error: unknown) => error as Error,
    );
    // The holder was another operation in this process; the lock file is not
    // even there, so pointing the reader at "another petdex process" would
    // send them hunting for a second CLI.
    expect(failure?.message).toContain(
      "another operation in this petdex process",
    );
    expect(failure?.message).not.toContain("another petdex process");

    const reader = createCredentialStore("file", { filePath });
    const reading = reader.get("tokens");
    await Bun.sleep(250);

    expect(
      await stat(filePath).then(
        () => true,
        () => false,
      ),
    ).toBe(true);
    expect(
      (await readdir(directory)).filter((n) => n.includes(".corrupt-")),
    ).toEqual([]);

    releaseHolder();
    await holder;
    await reading;
  });
});

describe("backend authority", () => {
  const authorityPath = () => backendAuthorityPath(filePath);
  const offline = (): CredentialStore => {
    // A process where the native module cannot load: the state that used to
    // fall back to the file.
    const fallbackProcess = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath,
      keychainService: "petdex-test",
    }) as unknown as { keyringPromise: Promise<null> };
    fallbackProcess.keyringPromise = Promise.resolve(null);
    return fallbackProcess as unknown as CredentialStore;
  };

  test("a keychain write records which backend owns the session", async () => {
    await store.set("petdex-session", "kc-value");

    const marker = JSON.parse(await readFile(authorityPath(), "utf8")) as {
      owners: Record<string, string>;
    };
    expect(marker.owners["petdex-session"]).toBe("keychain");
    if (process.platform !== "win32") {
      expect((await stat(authorityPath())).mode & 0o777).toBe(0o600);
    }
  });

  test("a keychain-owned session refuses read, write and logout without the module", async () => {
    // Without the marker this process would see an empty keychain, decide the
    // user is signed out, and "sign out" a session it cannot even see — or
    // write a file session that revives the older account later.
    await store.set("petdex-session", "kc-value");
    const withoutKeychain = offline();

    await expect(withoutKeychain.get("petdex-session")).rejects.toMatchObject({
      code: "storage",
      message: expect.stringContaining("system keychain"),
    });
    await expect(
      withoutKeychain.set("petdex-session", "file-value"),
    ).rejects.toMatchObject({ code: "storage" });
    await expect(
      withoutKeychain.delete("petdex-session"),
    ).rejects.toMatchObject({ code: "storage" });

    expect(native.get("default:petdex-session")).toBe("kc-value");
    expect((await fileValues())["petdex-session"]).toBeUndefined();
  });

  test("logout without the keychain fails closed instead of claiming success", async () => {
    await store.set("petdex-session", "kc-value");
    const withoutKeychain = offline();
    const auth = new ClerkCliAuth({
      clientId: "test-client",
      issuer: "https://auth.example.test",
      storage: withoutKeychain,
    });

    await expect(auth.logout()).rejects.toMatchObject({ code: "storage" });
    // The session is still there, and the store did not pretend otherwise.
    expect(native.get("default:petdex-session")).toBe("kc-value");
  });

  test("a keychain logout clears the marker, so the next process reads normally", async () => {
    await store.set("petdex-session", "kc-value");
    await store.delete("petdex-session");

    expect(await Bun.file(authorityPath()).exists()).toBe(false);
    // With nothing owned by the keychain, a process without the module simply
    // sees no session — the same answer the keychain would give.
    expect(await offline().get("petdex-session")).toBeNull();
  });

  test("a malformed marker fails closed on read, write and logout", async () => {
    // "Cannot tell who owns this session" is not "nobody does". Treating a
    // damaged marker as absent is how a process decides a keychain session is
    // signed out and writes a file copy over it.
    await writeFile(authorityPath(), "{not json");
    const fileStore = createCredentialStore("file", { filePath });

    for (const attempt of [
      () => fileStore.get("petdex-session"),
      () => fileStore.set("petdex-session", "file-value"),
      () => fileStore.delete("petdex-session"),
      () => fileStore.replaceIfUnchanged("petdex-session", null, "file-value"),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "storage" });
    }
    expect((await fileValues())["petdex-session"]).toBeUndefined();

    // The keychain-backed store refuses too: it cannot record or clear
    // ownership without reading the marker.
    await expect(
      store.set("petdex-session", "kc-value"),
    ).rejects.toMatchObject({ code: "storage" });
    const auth = new ClerkCliAuth({
      clientId: "test-client",
      issuer: "https://auth.example.test",
      storage: store,
    });
    await expect(auth.logout()).rejects.toMatchObject({ code: "storage" });
  });

  test("the offline compare-and-swap refuses a keychain-owned session", async () => {
    // A degraded process's `replaceIfUnchanged` is a file mutation like any
    // other: it checks ownership inside the lock, so a session the keychain
    // owns is never migrated into the file by a refresh.
    await store.set("petdex-session", "kc-value");
    const withoutKeychain = offline();

    await expect(
      withoutKeychain.replaceIfUnchanged("petdex-session", null, "file-value"),
    ).rejects.toMatchObject({ code: "storage" });
    expect((await fileValues())["petdex-session"]).toBeUndefined();
    expect(native.get("default:petdex-session")).toBe("kc-value");
  });

  test("the marker is written before the keychain value", async () => {
    // Write-ahead: a process that dies between the native write and the marker
    // would leave a keychain session nothing claims, and the next process
    // without the module would read the file instead.
    let markerAtWrite = false;
    onSetPassword = () => {
      markerAtWrite = existsSync(authorityPath());
    };

    await store.set("petdex-session", "kc-value");

    expect(markerAtWrite).toBe(true);
    const marker = JSON.parse(await readFile(authorityPath(), "utf8")) as {
      owners: Record<string, string>;
    };
    expect(marker.owners["petdex-session"]).toBe("keychain");
  });

  test("a keychain write that fails takes its write-ahead claim back", async () => {
    writeError = new Error("keychain locked");

    await expect(
      store.set("petdex-session", "kc-value"),
    ).rejects.toMatchObject({ code: "storage" });

    expect(await Bun.file(authorityPath()).exists()).toBe(false);
    expect(native.get("default:petdex-session")).toBeUndefined();
  });

  test.skipIf(resolveKeychainModule() !== null)(
    "production mode never imports the native module in this process",
    async () => {
      // With no resolvable install, a production store answers from the file and
      // leaves the module alone: an in-process write has no lock owner behind
      // it, which is the guarantee this store exists to keep.
      let touched = 0;
      onKeyringCall = () => {
        touched++;
      };

      const production = createCredentialStore("keychain", {
        filePath,
        keychainService: "petdex-test",
      });
      await production.set("petdex-session", "file-value");

      expect(touched).toBe(0);
      expect((await fileValues())["petdex-session"]).toBe("file-value");
      expect(native.get("default:petdex-session")).toBeUndefined();
    },
  );

  test("no keychain write happens when the authority marker cannot be fsynced", async () => {
    // The marker is written before the keychain on purpose. If its directory
    // cannot be fsynced, the marker is not durable and the keychain write must
    // not happen: a crash would leave a session nothing claims. The directory
    // here accepts the rename (write) but refuses to be opened for the fsync.
    const sealed = join(directory, "sealed-authority");
    await mkdir(sealed, { recursive: true, mode: 0o300 });
    await chmod(sealed, 0o300);
    let wrote = false;
    onSetPassword = () => {
      wrote = true;
    };
    try {
      const store = createCredentialStore("keychain", {
        keychainInWorker: false,
        filePath,
        keychainService: "petdex-test",
        authorityPath: join(sealed, "marker.json"),
      });

      await expect(
        store.set("petdex-session", "kc-value"),
      ).rejects.toMatchObject({
        code: "storage",
        message: expect.stringContaining("Failed to write"),
      });
      // The rename landed — the failure is the directory fsync that follows it,
      // which is what makes the marker durable.
      expect(existsSync(join(sealed, "marker.json"))).toBe(true);
      expect(wrote).toBe(false);
      expect(native.get("default:petdex-session")).toBeUndefined();
    } finally {
      await chmod(sealed, 0o700);
    }
  });

  test("a failed native write preserves the previous file session", async () => {
    // The older copy is the only one a process without the module could read
    // until the keychain has a newer value, so it is retired only after the
    // write is confirmed.
    await fallback.set("petdex-session", "previous-file-session");
    writeError = new Error("keychain locked");

    await expect(
      store.set("petdex-session", "kc-value"),
    ).rejects.toMatchObject({ code: "storage" });

    expect((await fileValues())["petdex-session"]).toBe(
      "previous-file-session",
    );
    expect(native.get("default:petdex-session")).toBeUndefined();
    // A write that definitely did not happen takes its claim back.
    expect(await Bun.file(backendAuthorityPath(filePath)).exists()).toBe(false);
  });

  test("a degraded process can still sign in and out of a file session", async () => {
    // No keychain owner recorded: the file is the session, and it keeps working
    // for a machine that never had the native module.
    await offline().set("petdex-session", "file-value");
    expect(await fallback.get("petdex-session")).toBe("file-value");
    await offline().delete("petdex-session");
    expect(await fallback.get("petdex-session")).toBeNull();
    expect(await Bun.file(authorityPath()).exists()).toBe(false);
  });
});

describe("keychain write guards", () => {
  test("a keychain write refuses to report success when the holder is killed", async () => {
    // The keychain API has no lock: the guard is the holder child, and the
    // kernel has already released the lock if it died. A write that keeps going
    // is a write without a lock, so it must not be reported as committed.
    const store1 = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath,
      keychainService: "petdex-test",
    });
    await store1.set("tokens", "A");

    const killer = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath,
      keychainService: "petdex-test",
    });
    onKeyringCall = () => {
      onKeyringCall = undefined;
      const holderPid = holderPidForTests();
      if (holderPid !== null) process.kill(holderPid, "SIGKILL");
    };

    await expect(killer.replaceIfUnchanged("tokens", "A", "B")).rejects
      .toMatchObject({ code: "storage" });
  });
});

describe("keychain compare-and-swap honesty", () => {
  const A = JSON.stringify({ accessToken: "A", expiresAt: 1 });
  const refreshed = JSON.stringify({ accessToken: "A-refreshed", expiresAt: 2 });
  const B = JSON.stringify({ accessToken: "B", expiresAt: 3 });

  test("a stale expectation is refused and the newer login survives", async () => {
    // The compare-and-swap is what keeps a refresh derived from one session from
    // replacing another. The keychain has no CAS of its own: the guarantee comes
    // from every mutation taking the shared lock, so a login that commits first
    // makes the refresh's comparison see the login's bytes and refuse.
    const refresher = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath,
      keychainService: "petdex-test",
    });
    const login = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath,
      keychainService: "petdex-test",
    });

    await login.set("tokens", A);
    // The login for another account lands before the refresh writes.
    await login.set("tokens", B);

    expect(await refresher.replaceIfUnchanged("tokens", A, refreshed)).toBe(
      false,
    );
    expect(native.get("default:tokens")).toBe(B);
    expect(await refresher.get("tokens")).toBe(B);
  });

  test("a matching expectation lands, and the newer value is what reads back", async () => {
    const store1 = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath,
      keychainService: "petdex-test",
    });
    await store1.set("tokens", A);

    expect(await store1.replaceIfUnchanged("tokens", A, refreshed)).toBe(true);
    expect(native.get("default:tokens")).toBe(refreshed);
    expect(await store1.get("tokens")).toBe(refreshed);
    // A second swap on the old expectation is refused.
    expect(await store1.replaceIfUnchanged("tokens", A, B)).toBe(false);
    expect(native.get("default:tokens")).toBe(refreshed);
  });

  test("a refresh and a login racing end with one whole session", async () => {
    // Both mutations run under the same lock, so the two outcomes are "the
    // refresh landed first and the login replaced it" or "the login landed
    // first and the refresh refused" — never a mix.
    const refresher = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath,
      keychainService: "petdex-test",
    });
    const login = createCredentialStore("keychain", {
      keychainInWorker: false,
      filePath,
      keychainService: "petdex-test",
    });
    await login.set("tokens", A);

    const [, swapped] = await Promise.all([
      login.set("tokens", B),
      refresher.replaceIfUnchanged("tokens", A, refreshed),
    ]);

    const stored = native.get("default:tokens");
    if (swapped) {
      // The refresh won the lock, then the login replaced it.
      expect(stored).toBe(B);
    } else {
      // The login won; the refresh saw the new bytes and wrote nothing.
      expect(stored).toBe(B);
    }
    expect(["A", refreshed, B].includes(stored as string)).toBe(true);
  });
});
