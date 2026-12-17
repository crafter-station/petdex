import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  access,
  mkdir,
  open,
  stat,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { FileMutexTimeoutError, withFileMutex } from "./file-mutex.js";

/**
 * One exclusive lock over the credential store, held for a whole mutation — and
 * the process that performs the mutation.
 *
 * The protocol is fixed per platform, from fixed absolute paths and never a
 * `PATH` lookup:
 *
 *   macOS/BSD  /usr/bin/lockf -k -s -t <secs> <lock> <node> -e <worker>
 *   Linux      /usr/bin/flock | /bin/flock -x -w <secs> <lock> <node> -e <worker>
 *   Windows    refused: `CredentialLockUnavailableError`
 *
 * `lockf`/`flock` take the kernel lock, then exec the worker, so the worker
 * *is* the lock holder. The parent never touches the credential file itself: it
 * sends `rename` / `unlink` / `fsyncDir` requests over stdin and the worker
 * executes them with `renameSync` / `unlinkSync` **inside the process the kernel
 * lock belongs to**. That closes the last window the previous design had — a
 * parent that lost its lock could still issue a `rename` afterwards, and no
 * amount of checking in the parent can make that safe. A worker that is
 * `SIGKILL`ed is physically gone: it cannot execute a late rename for a writer
 * whose lock a successor has since taken, and the successor's bytes survive.
 *
 * The kernel releases the lock when the worker exits, including when it is
 * killed, so there is no stale-lock recovery, no pid probe and no mtime
 * heuristic. `assertOwned` asks the only question that matters — is the holder
 * still alive — and the worker answers writes itself.
 *
 * Windows has neither tool and Node exposes no advisory file lock, so this build
 * refuses rather than run a userspace lock nobody else honours: a rename that
 * races another process's is exactly the bug this module exists to prevent.
 */

export const LOCK_SUFFIX = ".lock";

export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
/** How long one worker request may take before the section is declared dead. */
export const DEFAULT_MUTATION_TIMEOUT_MS = 10_000;

/** Printed by the worker once the kernel has granted the lock. */
const READY = "READY";

/** Absolute locations, in order. Never a `PATH` lookup. */
const KERNEL_TOOLS: Record<string, Array<{ kind: "lockf" | "flock"; path: string }>> =
  {
    darwin: [{ kind: "lockf", path: "/usr/bin/lockf" }],
    freebsd: [{ kind: "lockf", path: "/usr/bin/lockf" }],
    openbsd: [{ kind: "lockf", path: "/usr/bin/lockf" }],
    netbsd: [{ kind: "lockf", path: "/usr/bin/lockf" }],
    linux: [
      { kind: "flock", path: "/usr/bin/flock" },
      { kind: "flock", path: "/bin/flock" },
    ],
  };

/**
 * The worker: acquire nothing, mutate on request.
 *
 * It runs after `lockf`/`flock` has taken the lock, so every filesystem call
 * below happens while the kernel lock is held by this very process. Requests are
 * newline-delimited JSON; replies are `{"ok":true}` or `{"ok":false,error}`.
 * `quit` answers and exits, which releases the lock.
 */
const WORKER_SCRIPT = `
const fs = require("node:fs");
const { StringDecoder } = require("node:string_decoder");
const write = (value, after) => process.stdout.write(value + "\\n", after);
const reply = (body) => write(JSON.stringify(body));
const modules = new Map();
const loadModule = (specifier) => {
  if (modules.has(specifier)) return modules.get(specifier);
  const loaded = require(specifier);
  modules.set(specifier, loaded);
  return loaded;
};
const handle = (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    reply({ ok: false, error: "the lock worker received a request it could not parse" });
    return;
  }
  if (message.op === "quit") {
    write(JSON.stringify({ ok: true }), () => process.exit(0));
    return;
  }
  try {
    if (message.op === "keychain") {
      // The native credential store, driven from inside the lock owner. The
      // secret arrives on stdin and never on argv or in the environment, where
      // any process on the machine could read it.
      const loaded = loadModule(message.module);
      const Entry = loaded.Entry || (loaded.default && loaded.default.Entry);
      if (typeof Entry !== "function") throw new Error("the keychain module has no Entry");
      const entry = new Entry(message.service, message.account);
      if (message.action === "get") {
        reply({ ok: true, value: entry.getPassword() ?? null });
        return;
      }
      if (message.action === "set") {
        entry.setPassword(message.value);
        reply({ ok: true });
        return;
      }
      if (message.action === "delete") {
        reply({ ok: true, value: entry.deletePassword() === true });
        return;
      }
      throw new Error("unknown keychain action");
    } else if (message.op === "rename") {
      fs.renameSync(message.from, message.to);
    } else if (message.op === "unlink") {
      try {
        fs.unlinkSync(message.path);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    } else if (message.op === "fsyncDir") {
      // Strict on purpose: a directory that cannot be fsynced must fail the
      // write that depends on it, not be reported as durable. Swallowing this
      // would let a caller commit a keychain session whose authority marker was
      // never persisted.
      const fd = fs.openSync(message.dir, "r");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      throw new Error("unknown operation");
    }
    reply({ ok: true });
  } catch (error) {
    reply({ ok: false, error: String((error && error.message) || error) });
  }
};
let buffer = "";
const decoder = new StringDecoder("utf8");
process.stdin.on("data", (chunk) => {
  // A multi-byte character can straddle two pipe reads; decoding each chunk on
  // its own would corrupt it, and the value being written is a credential.
  buffer += decoder.write(chunk);
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim()) handle(line);
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
write("${READY}");
`;

export interface CredentialLockOptions {
  lockPath: string;
  /** How long a caller waits for the in-process mutex and the lock itself. */
  timeoutMs?: number;
  /** How long one worker request may take before the worker is killed. */
  mutationTimeoutMs?: number;
  /**
   * Filesystem path of the native keychain module, when the worker should drive
   * it. Empty means "this section touches files only".
   */
  keychainModulePath?: string;
}

/**
 * Which wait ran out. The in-process mutex is only ever held by another
 * operation in *this* process, while the lock itself means another petdex
 * process — the reader's fix differs, so the error says which.
 */
export class CredentialLockTimeoutError extends Error {
  readonly waitedOn: "mutex" | "lock-file";
  readonly timeoutMs: number;

  constructor(waitedOn: "mutex" | "lock-file", timeoutMs: number) {
    super(`no turn at the credential lock within ${timeoutMs}ms`);
    this.name = "CredentialLockTimeoutError";
    this.waitedOn = waitedOn;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * The section lost its lock, or its worker stopped answering.
 *
 * A distinct type because the state after one is *ambiguous*: the commit may or
 * may not have happened, so a caller must not treat it like a write that failed
 * cleanly (rolling back a claim, retrying a file retirement) without knowing
 * that.
 */
export class CredentialLockLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialLockLostError";
  }
}

/** The lock cannot be taken on this host. Never a fallback. */
export class CredentialLockUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialLockUnavailableError";
  }
}

/**
 * Filesystem mutations a lock section may perform.
 *
 * Every call is executed by the lock-owning worker, so a mutation cannot land
 * after the lock has moved on.
 */
export interface LockedMutator {
  /** Atomically replace `to` with `from`. */
  rename(from: string, to: string): Promise<void>;
  /** Remove `path`, tolerating its absence. */
  unlink(path: string): Promise<void>;
  /** `fsync` a directory. Best effort, like the worker's own. */
  fsyncDir(path: string): Promise<void>;
  /** Refuse the section if the lock holder is gone. */
  assertOwned(): Promise<void>;
  /**
   * The native credential store, driven by the lock owner.
   *
   * Present when the worker can load the real keychain module: then the read,
   * the compare and the write all happen inside the process that holds the
   * kernel lock, and the secret travels only over the private pipe between this
   * process and its own worker — never on argv or in the environment.
   */
  keychain?: {
    get(service: string, account: string): Promise<string | null>;
    set(service: string, account: string, value: string): Promise<void>;
    delete(service: string, account: string): Promise<boolean>;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let kernelTool: Promise<{ kind: "lockf" | "flock"; path: string } | null> | null =
  null;

type KernelTool = { kind: "lockf" | "flock"; path: string };

/** The platform's tool, resolved once from fixed absolute paths. */
function findKernelTool(): Promise<KernelTool | null> {
  kernelTool ??= (async (): Promise<KernelTool | null> => {
    for (const candidate of KERNEL_TOOLS[process.platform] ?? []) {
      try {
        await access(candidate.path, constants.X_OK);
        return candidate;
      } catch {
        // Not installed at this absolute path.
      }
    }
    return null;
  })();
  return kernelTool;
}

/**
 * Run `operation` while holding the credential lock, in-process and across
 * processes. One deadline bounds both waits, so a caller that promises its own
 * timeout bounds the whole stall rather than each half.
 */
export async function withCredentialLock<T>(
  options: CredentialLockOptions,
  operation: (mutator: LockedMutator) => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  return withFileMutex(
    options.lockPath,
    async () => {
      const session = await startWorker(
        options.lockPath,
        Math.max(1, deadline - Date.now()),
        options.keychainModulePath ?? "",
        options.mutationTimeoutMs,
      );
      try {
        return await operation(session.mutator);
      } finally {
        await session.stop();
      }
    },
    timeoutMs,
  ).catch((error: unknown) => {
    if (error instanceof FileMutexTimeoutError)
      throw new CredentialLockTimeoutError("mutex", timeoutMs);
    throw error;
  });
}

interface WorkerSession {
  mutator: LockedMutator;
  stop(): Promise<void>;
}

/**
 * Split a byte stream into lines without corrupting multi-byte characters.
 *
 * A pipe delivers bytes, not characters: a reply carrying `ñ` or `🚀` can have
 * that character split across two reads, and decoding each chunk on its own
 * turns it into replacement characters. The same decoder is used by the worker
 * for its requests, so a secret survives the round trip byte for byte.
 */
export function lineDecoder(
  onLine: (line: string) => void,
): (chunk: Buffer | string) => void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  return (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      onLine(line);
    }
  };
}

/**
 * The argv for the platform's lock tool, ending with this build's worker.
 *
 * `--no-fork` matters: without it util-linux's `flock` forks and the tracked pid
 * is the wrapper, so killing it can leave the real worker — and the lock — alive
 * behind a parent that looks dead. With it, the pid this process spawned is the
 * process the kernel locked for.
 */
export function kernelLockArgs(
  kind: "lockf" | "flock",
  lockPath: string,
  seconds: number,
): string[] {
  const worker = [process.execPath, "-e", WORKER_SCRIPT];
  return kind === "lockf"
    ? ["-k", "-s", "-t", String(seconds), lockPath, ...worker]
    : ["--no-fork", "-x", "-w", String(seconds), lockPath, ...worker];
}

async function startWorker(
  lockPath: string,
  timeoutMs: number,
  keychainModulePath: string,
  mutationTimeoutMs?: number,
): Promise<WorkerSession> {
  if (process.platform === "win32") {
    throw new CredentialLockUnavailableError(
      "credential storage needs an OS file lock, and this build has no Windows lock implementation; refusing rather than writing without one",
    );
  }
  const tool = await findKernelTool();
  if (!tool) {
    throw new CredentialLockUnavailableError(
      `credential storage needs an OS file lock: ${process.platform} requires ${
        KERNEL_TOOLS[process.platform]?.map((entry) => entry.path).join(" or ") ??
        "a lock tool"
      }, and this host has none`,
    );
  }

  const lock = resolve(lockPath);
  try {
    await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
    // Create it here, so an unusable path is reported as such instead of as the
    // tool failing to start. The lock is the kernel lock, not the file's
    // existence.
    const handle = await open(lock, "a", 0o600);
    await handle.close();
  } catch (error) {
    throw new Error(
      `cannot prepare the lock file ${lock}: ${describe(error)}`,
    );
  }

  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const args = kernelLockArgs(tool.kind, lock, seconds);

  const child = spawn(tool.path, args, {
    // stdout carries the protocol; stderr is dropped so a chatty runtime cannot
    // fill a pipe nobody reads and wedge the lock holder.
    stdio: ["pipe", "pipe", "ignore"],
  });
  holder = child;

  const ready = await waitForReady(child, timeoutMs);
  if (!ready) {
    killChild(child);
    if (holder === child) holder = null;
    throw new CredentialLockTimeoutError("lock-file", timeoutMs);
  }

  return {
    mutator: workerMutator(
      child,
      keychainModulePath,
      mutationTimeoutMs ?? DEFAULT_MUTATION_TIMEOUT_MS,
    ),
    stop: async () => {
      await stopWorker(child);
      if (holder === child) holder = null;
    },
  };
}

/**
 * The request/reply channel to the lock-owning worker.
 *
 * One request is in flight at a time: the session is a lock section, and
 * interleaving two mutations from one caller would only make the reply order
 * ambiguous. A request that gets no reply because the worker died is rejected,
 * which is what makes a killed holder abort the write rather than silently
 * continue without it.
 */
function workerMutator(
  child: ChildProcess,
  keychainModulePath: string,
  mutationTimeoutMs: number,
): LockedMutator {
  let pending:
    | { resolve: (value: unknown) => void; reject: (error: Error) => void }
    | null = null;
  /**
   * A mutator whose worker timed out, died or answered with garbage is dead for
   * good. Replies are matched to requests by order, so a late reply to an
   * abandoned request would settle whichever request is waiting next — the
   * section has to stop instead.
   */
  let poisoned: Error | null = null;
  const dead = () =>
    new CredentialLockLostError(
      "the credential lock holder exited before the write was committed; the write was not committed",
    );
  const poison = (error: Error) => {
    poisoned ??= error;
    killChild(child);
    return poisoned;
  };

  const settleNext = (reply: { ok: boolean; error?: string } | Error) => {
    const request = pending;
    pending = null;
    if (!request) return;
    if (reply instanceof Error) request.reject(reply);
    else if (reply.ok) request.resolve(reply);
    else request.reject(new Error(reply.error ?? "the lock worker failed"));
  };

  const readLine = lineDecoder((raw) => {
    const line = raw.trim();
    if (!line || line === READY) return;
    try {
      settleNext(JSON.parse(line) as { ok: boolean; error?: string });
    } catch {
      settleNext(new Error("the lock worker sent a reply that is not JSON"));
    }
  });
  child.stdout?.on("data", readLine);
  child.once("exit", () => {
    poisoned ??= dead();
    settleNext(poisoned);
  });
  child.once("error", () => {
    poisoned ??= dead();
    settleNext(poisoned);
  });

  const send = <T>(message: Record<string, unknown>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (poisoned) {
        reject(poisoned);
        return;
      }
      if (pending) {
        reject(new Error("the lock worker is already handling a request"));
        return;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        reject(poison(dead()));
        return;
      }
      if (!child.stdin?.writable) {
        reject(poison(dead()));
        return;
      }
      const timer = setTimeout(() => {
        // A worker that stopped answering may still have the mutation queued:
        // killing it is the only way to be sure it cannot run it after this
        // process has moved on, and its death is what releases the lock.
        settleNext(
          poison(
            new CredentialLockLostError(
              "the lock worker did not answer a request in time; the worker was killed and the section is dead",
            ),
          ),
        );
      }, mutationTimeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      pending = {
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      child.stdin.write(`${JSON.stringify(message)}\n`);
    });

  return {
    rename: async (from, to) => {
      await send({ op: "rename", from: resolve(from), to: resolve(to) });
    },
    unlink: async (path) => {
      await send({ op: "unlink", path: resolve(path) });
    },
    fsyncDir: async (path) => {
      await send({ op: "fsyncDir", dir: resolve(path) });
    },
    assertOwned: async () => {
      if (poisoned) throw poisoned;
      await assertHolderAlive(child);
    },
    keychain: {
      get: async (service, account) => {
        const reply = await send<{ value?: string | null }>({
          op: "keychain",
          action: "get",
          module: keychainModulePath,
          service,
          account,
        });
        return reply.value ?? null;
      },
      set: async (service, account, value) => {
        await send({
          op: "keychain",
          action: "set",
          module: keychainModulePath,
          service,
          account,
          value,
        });
      },
      delete: async (service, account) => {
        const reply = await send<{ value?: boolean }>({
          op: "keychain",
          action: "delete",
          module: keychainModulePath,
          service,
          account,
        });
        return reply.value === true;
      },
    },
  };
}

/**
 * The holder of the section this process is currently in, for tests that need
 * to kill it. Nothing in the product reads this.
 */
let holder: ChildProcess | null = null;

export function holderPidForTests(): number | null {
  return holder?.pid ?? null;
}

/**
 * Prove the holder is still alive.
 *
 * The kernel releases the lock exactly when the holder exits, so this is the
 * whole ownership question. A few event-loop turns are given to a
 * just-delivered exit to be observed, because `exitCode` is set by libuv's
 * SIGCHLD handling — without that, a check immediately after a kill would read a
 * stale `null`. The loop exits on the first turn that sees a live child, so it
 * costs nothing on the normal path.
 */
async function assertHolderAlive(child: ChildProcess): Promise<void> {
  for (let turn = 0; turn < 5; turn++) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new CredentialLockLostError(
        "the credential lock holder exited before the write was committed; the write was not committed",
      );
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function waitForReady(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let seen = "";
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      seen += String(chunk);
      if (seen.split("\n").includes(READY)) finish(true);
    };
    const onExit = () => finish(false);
    const onError = () => finish(false);
    // The tool enforces its own timeout (whole seconds, rounded up); this is the
    // outer bound on the same budget, so a tool that hangs cannot outlive the
    // caller's promise.
    const timer = setTimeout(() => finish(false), timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function stopWorker(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // Ask the worker to answer and exit; its exit is what releases the lock.
  const quit = new Promise<boolean>((resolve) => {
    child.once("exit", () => resolve(true));
    child.stdin?.write(`${JSON.stringify({ op: "quit" })}\n`);
    child.stdin?.end();
  });
  const exited = await Promise.race([
    quit,
    sleep(2_000).then(() => false),
  ]);
  if (!exited) killChild(child);
}

function killChild(child: ChildProcess): void {
  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

function describe(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return detail.replace(/\s+/g, " ").trim();
}

/** Kept for the stores' filesystem probes; not part of the lock protocol. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
