import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

import type { CredentialStore, StorageKind } from "../types.js";
import { ClerkCliAuthError } from "../types.js";
import {
  CredentialLockLostError,
  CredentialLockTimeoutError,
  type CredentialLockOptions,
  LOCK_SUFFIX,
  type LockedMutator,
  withCredentialLock,
} from "./credential-lock.js";

export interface CreateStoreOptions {
  keychainService?: string;
  environment?: string;
  filePath?: string;
  /**
   * Where the cross-process lock lives. Defaults to the credential file plus
   * `.lock`. The keychain store and the file store standing in for it must share
   * this path: it is what serializes a login, a refresh, a logout and a repair
   * against each other.
   */
  lockPath?: string;
  /** How long a mutation waits for the lock before it is reported as busy. */
  lockTimeoutMs?: number;
  /** How long one worker request may take before the worker is killed. */
  mutationTimeoutMs?: number;
  /**
   * Path of the keychain module the lock worker should load. Defaults to the
   * resolved install; tests point it at a stand-in.
   */
  keychainModulePath?: string;
  /**
   * Where the backend-authority marker lives. Defaults to a hashed
   * `backend-<hash>.json` beside the credential file, scoped to that file's
   * namespace the way its lock file is: it says which backend owns a session,
   * and two environments in one directory must not share it.
   */
  authorityPath?: string;
  /**
   * Drive the native keychain module from the lock owner (default). Tests and
   * embedders that inject their own module set this to false.
   */
  keychainInWorker?: boolean;
}

type KeyringModule = typeof import("@napi-rs/keyring");

function storageError(message: string, error: unknown): ClerkCliAuthError {
  if (error instanceof ClerkCliAuthError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  const wrapped = new ClerkCliAuthError("storage", `${message}: ${detail}`);
  // Kept so a caller can still tell a lock fault from a plain failure: the two
  // need opposite reactions when a claim is on the line.
  wrapped.cause = error;
  return wrapped;
}

/**
 * Whether a failure came from the lock (lost holder, dead worker, timeout).
 *
 * The distinction matters exactly once: after a failed native write, a claim may
 * be rolled back only if the write definitely did not happen. A lock fault means
 * it may have — the worker could have executed it before dying — so the claim
 * stays, and the next process fails closed instead of reading a stale copy.
 */
function isLockFault(error: unknown): boolean {
  for (let current = error, depth = 0; depth < 5; depth++) {
    if (
      current instanceof CredentialLockTimeoutError ||
      current instanceof CredentialLockLostError
    )
      return true;
    const cause = (current as { cause?: unknown } | null)?.cause;
    if (cause === undefined || cause === current) return false;
    current = cause;
  }
  return false;
}

function environmentName(options?: CreateStoreOptions): string {
  return options?.environment ?? "default";
}

export function defaultCredentialFilePath(environment: string): string {
  return join(homedir(), ".config", "clerk-cli-auth", `${environment}.json`);
}

/**
 * Where the backend-authority marker for a credential file lives.
 *
 * Scoped to that file's namespace, the same way its lock file is: two
 * environments (`default.json`, `work.json`) in one directory are two separate
 * sessions and must never share an owner map, or a login as one would make the
 * other's session unreadable. A hash keeps the name unambiguous and bounded
 * while the directory stays the private credential directory.
 */
export function backendAuthorityPath(credentialFilePath: string): string {
  const resolved = resolve(credentialFilePath);
  const digest = createHash("sha256").update(resolved).digest("hex").slice(0, 16);
  return join(dirname(resolved), `backend-${digest}.json`);
}

/**
 * Quarantined credential files already reported by this process. A CLI command
 * can read the store several times; the user needs to learn about a torn file
 * once, not once per lookup.
 */
const discardedWarnings = new Set<string>();

/**
 * Create the credential directory private, or fail.
 *
 * A credential directory another user can read is a credential leak, so this
 * does not degrade: if the directory cannot be created `0700`, or narrowed to
 * `0700` when it already existed, the write that needed it is refused.
 */
async function ensurePrivateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw storageError(`Failed to create credential directory ${path}`, error);
  }
  let mode: number;
  try {
    mode = (await stat(path)).mode;
  } catch (error) {
    throw storageError(`Failed to inspect credential directory ${path}`, error);
  }
  if ((mode & 0o077) === 0) return;
  try {
    // `mkdir` leaves an existing directory's mode alone, so one made by an older
    // build (or by the user) is narrowed here, before anything is written.
    await chmod(path, 0o700);
  } catch (error) {
    throw storageError(
      `Failed to make credential directory ${path} private`,
      error,
    );
  }
}

/**
 * Write `content` to `path` privately and atomically, through the lock owner.
 *
 * The backend-authority marker is not a secret, but it lives beside the
 * credential and says who owns the session: it is written `0600` in a `0700`
 * directory, through a temporary file the worker renames into place, like the
 * credential itself.
 */
async function writePrivateFile(
  path: string,
  content: string,
  mutator: LockedMutator,
): Promise<void> {
  await ensurePrivateDirectory(dirname(path));
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await mutator.rename(temporary, path);
    // Before anything that depends on the marker (the keychain write) runs, the
    // rename has to be durable: a crash that leaves a keychain session with no
    // persisted owner is the state the marker exists to prevent.
    await mutator.fsyncDir(dirname(path));
  } catch (error) {
    await mutator.unlink(temporary).catch(() => {});
    throw storageError(`Failed to write ${path}`, error);
  }
}

export interface BackendAuthority {
  /** Keys whose session the keychain owns. */
  owners: Record<string, "keychain">;
}

/**
 * Read the backend-authority marker, or fail closed.
 *
 * A missing marker means "no session is owned by the keychain", which is a fact
 * this store may act on. A marker it cannot parse, or one written by a newer
 * build, is *not* the same thing: treating it as absent is how a process would
 * decide a keychain session is signed out and write a file copy over it. The
 * only safe answer to "I cannot tell who owns this session" is to refuse.
 */
export async function readAuthorityFile(
  path: string,
): Promise<BackendAuthority> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { owners: {} };
    throw storageError("read the backend marker", error);
  }

  const damaged = () =>
    storageError(
      "read the backend marker",
      new Error(
        "the backend marker is unreadable, so this store cannot tell which backend owns the session; nothing was changed",
      ),
    );

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw damaged();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw damaged();
  const record = parsed as { version?: unknown; owners?: unknown };
  if (record.version !== undefined && record.version !== 1) throw damaged();
  if (!record.owners || typeof record.owners !== "object" || Array.isArray(record.owners))
    throw damaged();

  const owners: Record<string, "keychain"> = {};
  for (const [key, value] of Object.entries(record.owners)) {
    if (value !== "keychain") throw damaged();
    owners[key] = "keychain";
  }
  return { owners };
}

/** Persist the marker through the lock owner. The caller holds the lock. */
export async function writeAuthorityFile(
  path: string,
  authority: BackendAuthority,
  mutator: LockedMutator,
): Promise<void> {
  if (Object.keys(authority.owners).length === 0) {
    await mutator.unlink(path);
    return;
  }
  await writePrivateFile(
    path,
    `${JSON.stringify({ version: 1, owners: authority.owners }, null, 2)}\n`,
    mutator,
  );
}

class MemoryCredentialStore implements CredentialStore {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  /**
   * Exact compare-and-swap: one process's map, one synchronous step, so no other
   * write can land between the compare and the set.
   */
  async replaceIfUnchanged(
    key: string,
    expected: string | null,
    value: string,
    guard?: { key: string; expected: string | null },
  ): Promise<boolean> {
    if ((this.values.get(key) ?? null) !== expected) return false;
    if (guard && (this.values.get(guard.key) ?? null) !== guard.expected)
      return false;
    this.values.set(key, value);
    return true;
  }
}

class FileCredentialStore implements CredentialStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly lock: CredentialLockOptions;
  private readonly filePath: string;
  private readonly authorityPath: string;

  constructor(
    filePath: string,
    options: Pick<
      CreateStoreOptions,
      "lockPath" | "lockTimeoutMs" | "authorityPath"
    > = {},
  ) {
    this.filePath = resolve(filePath);
    this.lock = {
      lockPath: resolve(options.lockPath ?? `${this.filePath}${LOCK_SUFFIX}`),
      timeoutMs: options.lockTimeoutMs,
    };
    this.authorityPath =
      options.authorityPath ?? backendAuthorityPath(this.filePath);
  }

  /**
   * Refuse to touch a key the keychain owns.
   *
   * This store is the keychain's fallback and, on a machine without the native
   * module, the store a command actually uses. Either way the file must never
   * stand in for a keychain session: answering a read from an older copy is how
   * a previous account came back, and writing one is how a live session is
   * buried. The marker is read here, not by the caller, so no file mutation can
   * skip the check — the compare-and-swap included.
   */
  private async assertKeychainDoesNotOwn(key: string): Promise<void> {
    const { owners } = await readAuthorityFile(this.authorityPath);
    if (owners[key] !== "keychain") return;
    throw storageError(
      `use the keychain for ${key}`,
      new Error(
        "this session is stored in the system keychain, which this process cannot reach; nothing was changed. Fix the keychain and run the command again.",
      ),
    );
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * Hold the cross-process lock for one read-modify-write.
   *
   * Each write rewrites the whole file, so an unlocked read-modify-write would
   * drop a key a concurrent writer had just stored. A lock that cannot be
   * created at all is therefore a reported storage error, never a fallback to an
   * unlocked write.
   */
  private async withLock<T>(
    operation: (mutator: LockedMutator) => Promise<T>,
  ): Promise<T> {
    try {
      return await withCredentialLock(this.lock, (lock) =>
        operation({
          ...lock,
          assertOwned: async () => {
            try {
              await lock.assertOwned();
            } catch (error) {
              // The ownership check guards a commit, so its refusal is reported
              // as the write's own failure.
              throw storageError(
                `commit under lock ${this.lock.lockPath}`,
                error,
              );
            }
          },
        }),
      );
    } catch (error) {
      if (error instanceof CredentialLockTimeoutError)
        throw storageError(
          `acquire lock ${this.lock.lockPath}`,
          new Error(
            error.waitedOn === "mutex"
              ? `the credential file is busy (another operation in this petdex process held it) past ${error.timeoutMs}ms`
              : `the credential file is busy (held by another petdex process) past ${error.timeoutMs}ms`,
          ),
        );
      // An unusable lock (a path that cannot be created, a permission error) is
      // reported, never skipped: there is no unlocked fallback.
      throw storageError(`create lock ${this.lock.lockPath}`, error);
    }
  }

  private async readAll(): Promise<Record<string, string>> {
    const { values, corrupt } = await this.readSnapshot();
    if (corrupt !== undefined) await this.discardCorrupt(corrupt);
    return values;
  }

  /**
   * Read and parse once, saying whether the bytes were torn.
   *
   * `corrupt` carries the content that failed to parse so the caller can discard
   * *those* bytes rather than whatever the path holds later. Undefined means the
   * read was fine (including absent or empty).
   */
  private async readSnapshot(): Promise<{
    values: Record<string, string>;
    corrupt?: string;
  }> {
    let content: string;
    try {
      content = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { values: {} };
      throw storageError(
        `Failed to read credential file ${this.filePath}`,
        error,
      );
    }
    if (!content.trim()) return { values: {} };

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return { values: {}, corrupt: content };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { values: {}, corrupt: content };
    }

    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") result[key] = value;
    }
    return { values: result };
  }

  /**
   * Remove a file that cannot be parsed, and behave like an empty store.
   *
   * The file is discarded rather than kept: its contents are the unencrypted
   * session secrets the store exists to hold, so a `.corrupt-*` copy beside the
   * credential would be a second unprotected copy of a token. The user is told
   * the record was unreadable and that signing in again is the fix; nothing
   * about the bytes is printed, because a damaged record can hold anything.
   *
   * The removal is a write, so it takes the same lock as one: a reader holding a
   * snapshot from before a writer replaced the file re-reads inside the lock and
   * discards only bytes that are *still* torn. A freshly written credential is
   * never discarded from a stale snapshot.
   */
  private async discardCorrupt(expected: string): Promise<void> {
    await this.withLock(async (mutator) => {
      const { corrupt } = await this.readSnapshot();
      if (corrupt !== expected) return;
      await this.discardCorruptLocked(mutator);
    });
  }

  /** Read inside the lock section, where `withLock` is already held. */
  private async readAllLocked(
    mutator: LockedMutator,
  ): Promise<Record<string, string>> {
    const { values, corrupt } = await this.readSnapshot();
    if (corrupt !== undefined) await this.discardCorruptLocked(mutator);
    return values;
  }

  /** The removal half of `discardCorrupt`; the caller holds the lock. */
  private async discardCorruptLocked(mutator: LockedMutator): Promise<void> {
    try {
      // One `unlink`, not a rename to a quarantine name: the caller holds the
      // lock and has just read these bytes, so this deletes exactly the file
      // that could not be parsed — and leaves no copy of the secrets anywhere,
      // not even one that a later cleanup could miss. The lock owner performs
      // it, so it cannot land after the lock has moved on.
      await mutator.unlink(this.filePath);
    } catch {
      return;
    }
    if (discardedWarnings.has(this.filePath)) return;
    discardedWarnings.add(this.filePath);
    console.warn(
      "The petdex credentials file could not be read and was discarded. Run `petdex login` to sign in again.",
    );
  }

  /**
   * Replace the file with `values`, atomically and privately.
   *
   * The temporary file is created with `O_CREAT | O_EXCL` and mode `0600` in the
   * destination directory, so the secret is private on disk from its first byte
   * and a stale name cannot be reused. It is `fsync`ed before the rename, so a
   * crash after the commit cannot leave bytes that never reached the disk, and
   * the rename inside one directory is atomic, so a reader sees the previous
   * contents or the complete new ones.
   *
   * The rename itself is executed by the lock owner. That is the part no check
   * in this process can guarantee: a parent whose lock was taken over could
   * still issue its own `rename` a moment later, and checking before and after
   * cannot close a window between two syscalls. The lock-owning worker is dead
   * if its lock was taken from it, so it cannot rename anything then.
   *
   * There is no `chmod` after the rename: a permission change that fails there
   * would report an error for a write that is already committed. The mode is set
   * at creation, and a rename preserves it.
   */
  private async writeAll(
    values: Record<string, string>,
    mutator: LockedMutator,
  ): Promise<void> {
    const directory = dirname(this.filePath);
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await ensurePrivateDirectory(directory);
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(values, null, 2)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await mutator.assertOwned();
      await mutator.rename(temporary, this.filePath);
    } catch (error) {
      await mutator.unlink(temporary).catch(() => {});
      throw storageError(
        `Failed to write credential file ${this.filePath}`,
        error,
      );
    }
    await mutator.fsyncDir(directory);
    // After the commit as well: a holder that died between the check and the
    // rename released the lock to whoever came next, so this call cannot report
    // a write as the one that holds. The bytes did land, and the error says that
    // rather than claiming the write never happened.
    try {
      await mutator.assertOwned();
    } catch {
      throw storageError(
        `confirm the credential write to ${this.filePath}`,
        new Error(
          "the credential lock was lost after the write landed; the write is not reported as committed",
        ),
      );
    }
  }

  async get(key: string): Promise<string | null> {
    return this.enqueue(async () => {
      await this.assertKeychainDoesNotOwn(key);
      const values = await this.readAll();
      return values[key] ?? null;
    });
  }

  async set(key: string, value: string): Promise<void> {
    return this.enqueue(async () => {
      await this.withLock(async (mutator) => {
        // Inside the lock: a marker written between this read and the commit
        // would otherwise be answered from a file the keychain already owns.
        await this.assertKeychainDoesNotOwn(key);
        const values = await this.readAllLocked(mutator);
        values[key] = value;
        await this.writeAll(values, mutator);
      });
    });
  }

  async delete(key: string): Promise<void> {
    return this.enqueue(async () => {
      // Read once before locking: a delete of an absent key must not create the
      // file (and must not fail on a read-only home). The locked pass repeats
      // the check in case the key appeared in between.
      await this.assertKeychainDoesNotOwn(key);
      const preview = await this.readAll();
      if (!(key in preview)) return;
      await this.withLock(async (mutator) => {
        await this.assertKeychainDoesNotOwn(key);
        const values = await this.readAllLocked(mutator);
        if (!(key in values)) return;
        delete values[key];
        await this.writeAll(values, mutator);
      });
    });
  }

  /**
   * Compare-and-swap one key: write only when the stored record is still exactly
   * `expected`, and report whether the write happened.
   *
   * The read, the compare and the write all run inside one lock section, which is
   * what makes this a swap rather than a re-read-then-set that still loses the
   * race in the gap between the two. A damaged record reads as absent, so a
   * refused compare writes nothing — in particular it does not create the file
   * when `expected` is `null`.
   */
  async replaceIfUnchanged(
    key: string,
    expected: string | null,
    value: string,
    guard?: { key: string; expected: string | null },
  ): Promise<boolean> {
    return this.enqueue(async () =>
      this.withLock(async (mutator) => {
        // The offline compare-and-swap is a file mutation like any other, so it
        // refuses a key the keychain owns — inside the lock, where the answer
        // cannot change before the write.
        await this.assertKeychainDoesNotOwn(key);
        if (guard) await this.assertKeychainDoesNotOwn(guard.key);
        const values = await this.readAllLocked(mutator);
        if ((values[key] ?? null) !== expected) return false;
        if (guard && (values[guard.key] ?? null) !== guard.expected)
          return false;
        values[key] = value;
        await this.writeAll(values, mutator);
        return true;
      }),
    );
  }

  /**
   * Read one key **while the caller holds the lock**.
   *
   * The keychain store owns the same lock, so it can retire this file's copy of
   * a key inside its own section instead of between two: a read here cannot land
   * between a retirement and a keychain commit made by another process.
   */
  async getUnderLock(
    key: string,
    mutator: LockedMutator,
  ): Promise<string | null> {
    const values = await this.readAllLocked(mutator);
    return values[key] ?? null;
  }

  /**
   * Delete one key **while the caller holds the lock**.
   *
   * Deliberately skips the keychain-ownership check: the keychain store calls
   * this to retire the file's copy of a key it owns, under the same authority
   * the check would read.
   */
  async deleteUnderLock(key: string, mutator: LockedMutator): Promise<void> {
    const values = await this.readAllLocked(mutator);
    if (!(key in values)) return;
    delete values[key];
    await this.writeAll(values, mutator);
  }
}

/**
 * A file store that can be driven inside a lock section the caller already
 * holds. Used by the keychain store, which must retire the file's copy of a key
 * and write the keychain entry in one transaction.
 */
export interface FallbackUnderLock {
  getUnderLock(key: string, mutator: LockedMutator): Promise<string | null>;
  deleteUnderLock(key: string, mutator: LockedMutator): Promise<void>;
}

function isUnderLockStore(
  store: CredentialStore,
): store is CredentialStore & FallbackUnderLock {
  const candidate = store as Partial<FallbackUnderLock>;
  return (
    typeof candidate.getUnderLock === "function" &&
    typeof candidate.deleteUnderLock === "function"
  );
}

export interface KeychainStoreOptions {
  lockPath?: string;
  lockTimeoutMs?: number;
  mutationTimeoutMs?: number;
  keychainModulePath?: string;
  /** Where the backend-authority marker lives. Defaults to the credential dir. */
  authorityPath?: string;
  /**
   * Drive the native module from the lock owner (default). Tests and embedders
   * that inject their own module set this to false so the double runs in this
   * process.
   */
  keychainInWorker?: boolean;
}

/**
 * The keychain store, which falls back to a file store when the native keyring
 * is unavailable.
 *
 * **One authoritative backend per session.** Once the keyring loads, every read
 * and every write goes to the keychain, and a keychain that holds nothing means
 * "signed out" rather than "read the file instead". That rule fixes the revival
 * this store used to allow: clearing the file copy after a keychain write was
 * best effort, so a clear that failed left an older account's record where a
 * later keychain miss would read it as current. The file is now consulted only
 * when the keyring cannot load at all, and a retire that fails refuses the write
 * instead of committing a newer session an older copy could stand in for.
 *
 * **One transaction per mutation.** Every write takes the shared kernel lock and
 * does the whole job inside it: claim the key, commit the keychain entry, and
 * only then retire the file's copy. A logout does the same in the other
 * direction. Nothing can repopulate the file in between, because the file store
 * takes that same lock, and `replaceIfUnchanged` is a real compare-and-swap for
 * the same reason — the keyring API has none of its own, but nothing else can
 * write while the section is held.
 *
 * **Upgrade caveat.** The claim is what tells a process without the native
 * module that a session belongs to the keychain. A session written by a build
 * that predates the marker has none, so the first run after upgrading, on a
 * machine where the module cannot be loaded, falls back to the file store: with
 * no file copy it reports "signed out" and the keychain entry is untouched, and
 * with one it reads that copy. Signing in again (or any keychain write) records
 * the claim, and every session written by this build carries it.
 */
export class KeychainCredentialStore implements CredentialStore {
  private keyringPromise: Promise<KeyringModule | null> | null = null;
  private readonly lock: CredentialLockOptions;
  private readonly authorityPath: string;
  private readonly inWorker: boolean;
  private readonly workerModuleOverride: string | undefined;
  private workerModulePath: string | null | undefined;

  constructor(
    private readonly service: string,
    private readonly environment: string,
    private readonly fallback: CredentialStore,
    options: KeychainStoreOptions = {},
  ) {
    this.lock = {
      lockPath: resolve(
        options.lockPath ??
          `${defaultCredentialFilePath(environment)}${LOCK_SUFFIX}`,
      ),
      timeoutMs: options.lockTimeoutMs,
      mutationTimeoutMs: options.mutationTimeoutMs,
    };
    this.workerModuleOverride = options.keychainModulePath;
    this.authorityPath = resolve(
      options.authorityPath ??
        backendAuthorityPath(defaultCredentialFilePath(environment)),
    );
    this.inWorker = options.keychainInWorker ?? true;
  }

  private account(key: string): string {
    return `${this.environment}:${key}`;
  }

  private warnFallback(
    operation: string,
    error: unknown,
    detailNote?: string,
  ): void {
    const detail = error instanceof Error ? error.message : String(error);
    // `Cannot find package` means the optional native dep wasn't installed
    // (e.g. npx download). That's expected — the file store handles it. Only
    // surface real errors so users don't see a scary warning on every run.
    if (
      operation === "initialization" &&
      detail.includes("Cannot find package")
    ) {
      return;
    }
    const suffix = detailNote ? ` ${detailNote}` : "";
    console.warn(
      `Keychain ${operation} failed; using the file store instead. ${detail}${suffix}`,
    );
  }

  private async loadKeyring(): Promise<KeyringModule | null> {
    this.keyringPromise ??= import("@napi-rs/keyring").catch(
      (error: unknown) => {
        this.warnFallback("initialization", error);
        return null;
      },
    );
    return this.keyringPromise;
  }

  /**
   * Refuse to touch a key the keychain owns when the keychain is unreachable.
   *
   * The fail-closed half of "one authoritative backend per session": the file
   * must not stand in for a keychain session, so a read, a write and a logout
   * all fail with a reason instead of answering from — or clearing — the wrong
   * backend. The marker is read here and not by the caller so no path skips it.
   */
  private async assertReachable(key: string): Promise<void> {
    const { owners } = await readAuthorityFile(this.authorityPath);
    if (owners[key] !== "keychain") return;
    throw storageError(
      `use the keychain for ${key}`,
      new Error(
        "this session is stored in the system keychain, which this process cannot reach; nothing was changed. Fix the keychain and run the command again.",
      ),
    );
  }

  /** Run one mutation under the shared lock, with the lock owner's mutator. */
  private async withLock<T>(
    operation: (mutator: LockedMutator) => Promise<T>,
    keychainModulePath?: string,
  ): Promise<T> {
    const lock: CredentialLockOptions = keychainModulePath
      ? { ...this.lock, keychainModulePath }
      : this.lock;
    try {
      return await withCredentialLock(lock, (lockSection) =>
        operation({
          ...lockSection,
          assertOwned: async () => {
            try {
              await lockSection.assertOwned();
            } catch (error) {
              throw storageError(
                `commit under lock ${this.lock.lockPath}`,
                error,
              );
            }
          },
        }),
      );
    } catch (error) {
      if (error instanceof CredentialLockTimeoutError)
        throw storageError(
          `acquire lock ${this.lock.lockPath}`,
          new Error(
            error.waitedOn === "mutex"
              ? `the credentials are busy (another operation in this petdex process held them) past ${error.timeoutMs}ms`
              : `the credentials are busy (held by another petdex process) past ${error.timeoutMs}ms`,
          ),
        );
      throw error;
    }
  }

  /**
   * The backend this process will use, or null when there is none.
   *
   * In production the native module is **only** ever run by the lock owner: if
   * it cannot be resolved, this store does not import it into this process as a
   * consolation prize — an in-process write has no lock owner behind it, which
   * is the guarantee this whole store is built on. It reports "no backend" and
   * the store falls back to the file, where the authority marker makes a
   * keychain-owned session fail closed.
   *
   * `keychainInWorker: false` is the explicit opt-in for an injected module — a
   * test double, an embedder's own — which runs in this process because it is
   * not the real keychain at all.
   */
  private async backend(): Promise<KeychainBackend | null> {
    if (this.inWorker) {
      if (this.workerModulePath === undefined)
        this.workerModulePath =
          this.workerModuleOverride ?? resolveKeychainModule();
      return this.workerModulePath
        ? { kind: "worker", modulePath: this.workerModulePath }
        : null;
    }
    const keyring = await this.loadKeyring();
    return keyring ? { kind: "in-process", keyring } : null;
  }

  /** Read one record from whichever backend was resolved. */
  private async readKey(
    backend: KeychainBackend,
    account: string,
    mutator?: LockedMutator,
  ): Promise<string | null> {
    if (backend.kind === "worker") {
      if (!mutator?.keychain)
        throw storageError(
          "read the keychain credential",
          new Error("the lock owner has no keychain channel"),
        );
      return mutator.keychain.get(this.service, account);
    }
    const entry = new backend.keyring.Entry(this.service, account);
    return entry.getPassword() ?? null;
  }

  /** Write one record to whichever backend was resolved. */
  private async writeKey(
    backend: KeychainBackend,
    account: string,
    value: string,
    mutator?: LockedMutator,
  ): Promise<void> {
    if (backend.kind === "worker") {
      if (!mutator?.keychain)
        throw storageError(
          "write the keychain credential",
          new Error("the lock owner has no keychain channel"),
        );
      await mutator.keychain.set(this.service, account, value);
      return;
    }
    new backend.keyring.Entry(this.service, account).setPassword(value);
  }

  /** Delete one record from whichever backend was resolved. */
  private async removeKey(
    backend: KeychainBackend,
    account: string,
    mutator?: LockedMutator,
  ): Promise<void> {
    if (backend.kind === "worker") {
      if (!mutator?.keychain)
        throw storageError(
          "delete the keychain credential",
          new Error("the lock owner has no keychain channel"),
        );
      await mutator.keychain.delete(this.service, account);
      return;
    }
    new backend.keyring.Entry(this.service, account).deletePassword();
  }

  async get(key: string): Promise<string | null> {
    const backend = await this.backend();
    if (!backend) {
      await this.assertReachable(key);
      return this.fallback.get(key);
    }
    try {
      if (backend.kind === "in-process")
        return await this.readKey(backend, this.account(key));
      // A read runs inside a section too: the secret then never has to be read
      // by a process that does not hold the lock.
      return await this.withLock(
        (mutator) => this.readKey(backend, this.account(key), mutator),
        backend.modulePath,
      );
    } catch (error) {
      // The keyring is the authoritative backend for this session. Reading the
      // file here would answer with whatever an older build left behind, which
      // is the stale pairing this store must not produce.
      throw storageError("read the keychain credential", error);
    }
  }

  /**
   * Retire the file copy of `key` inside the lock section.
   *
   * A write leaves the file without a copy, so nothing can revive an older
   * record from it. The fallback file store exposes operations that assume the
   * caller holds the lock, so retirement and the keychain commit are one
   * transaction: no other process can repopulate the file in between, and a
   * failure to retire stops the write instead of committing a new value beside
   * an older readable one.
   *
   * A fallback injected by a test (or an embedder) may not expose those
   * operations. It then cannot take this lock, so it cannot run inside the
   * section; its retirement happens before the section and is reported the same
   * way.
   */
  private async retireFallback(
    key: string,
    mutator: LockedMutator,
  ): Promise<void> {
    try {
      if (isUnderLockStore(this.fallback)) {
        const existing = await this.fallback.getUnderLock(key, mutator);
        if (existing === null) return;
        await this.fallback.deleteUnderLock(key, mutator);
        return;
      }
      const existing = await this.fallback.get(key);
      if (existing === null) return;
      await this.fallback.delete(key);
    } catch (error) {
      throw storageError(
        "retire the older file copy before writing the keychain credential",
        error,
      );
    }
  }

  /**
   * Record that the keychain owns `key`, **before** the keychain write.
   *
   * Write-ahead on purpose: a process that dies between the native write and the
   * marker would leave a keychain session nothing claims, and the next process
   * without the module would read the file instead. Declaring ownership first
   * means the only failure mode is a marker for a session that never landed,
   * which `assertReachable` answers with "fix the keychain" rather than silently
   * reading a stale copy. `writePrivateFile` fsyncs the directory before this
   * returns, so the claim is durable before the keychain is touched.
   */
  private async ownKey(key: string, mutator: LockedMutator): Promise<boolean> {
    const authority = await readAuthorityFile(this.authorityPath);
    if (authority.owners[key] === "keychain") return false;
    authority.owners[key] = "keychain";
    await writeAuthorityFile(this.authorityPath, authority, mutator);
    return true;
  }

  /** Take the marker back after a keychain write that did not land. */
  private async disownKey(key: string, mutator: LockedMutator): Promise<void> {
    const authority = await readAuthorityFile(this.authorityPath);
    if (!(key in authority.owners)) return;
    delete authority.owners[key];
    await writeAuthorityFile(this.authorityPath, authority, mutator);
  }

  async set(key: string, value: string): Promise<void> {
    const backend = await this.backend();
    if (!backend) {
      await this.assertReachable(key);
      await this.fallback.set(key, value);
      return;
    }
    if (!isUnderLockStore(this.fallback))
      await this.retireFallback(key, previewMutator);
    try {
      await this.withLock(
        async (mutator) => {
          await mutator.assertOwned();
          // Write-ahead: the claim is durable before the keychain is touched.
          const claimed = await this.ownKey(key, mutator);
          try {
            await this.writeKey(backend, this.account(key), value, mutator);
          } catch (error) {
            // Roll the claim back only when the write definitely did not land.
            // A lock fault means it may have, and dropping the claim then would
            // hand the next keychain-less process a stale file copy.
            if (claimed && !isLockFault(error))
              await this.disownKey(key, mutator).catch(() => {});
            throw error;
          }
          await this.confirmAfterWrite(mutator);
          // Only now is the older file copy expendable: until the keychain has
          // the value and the claim is durable, it is the only copy a process
          // without the module could read.
          await this.retireFallback(key, mutator);
        },
        backend.kind === "worker" ? backend.modulePath : undefined,
      );
    } catch (error) {
      throw storageError("write the keychain credential", error);
    }
  }

  /**
   * Compare-and-swap one key, inside the shared lock.
   *
   * The reads, the compare and the write all happen in the section, and with the
   * real keychain they happen inside the lock owner: the keyring API has no
   * compare-and-swap of its own, so the section is the only thing that makes
   * this one. A compare that does not match writes nothing, and the write-ahead
   * marker follows the same rule.
   */
  async replaceIfUnchanged(
    key: string,
    expected: string | null,
    value: string,
    guard?: { key: string; expected: string | null },
  ): Promise<boolean> {
    const backend = await this.backend();
    if (!backend) {
      return this.fallback.replaceIfUnchanged(key, expected, value, guard);
    }

    if (!isUnderLockStore(this.fallback)) {
      await this.retireFallback(key, previewMutator);
      if (guard) await this.retireFallback(guard.key, previewMutator);
    }

    try {
      return await this.withLock(
        async (mutator) => {
          await mutator.assertOwned();
          const current = await this.readKey(
            backend,
            this.account(key),
            mutator,
          );
          const guardCurrent = guard
            ? await this.readKey(backend, this.account(guard.key), mutator)
            : null;
          if (current !== expected) return false;
          if (guard && guardCurrent !== guard.expected) return false;
          const claimed = await this.ownKey(key, mutator);
          try {
            await this.writeKey(backend, this.account(key), value, mutator);
          } catch (error) {
            if (claimed && !isLockFault(error))
              await this.disownKey(key, mutator).catch(() => {});
            throw error;
          }
          await this.confirmAfterWrite(mutator);
          // The old copy goes last, for the same reason as in `set`.
          await this.retireFallback(key, mutator);
          if (guard) await this.retireFallback(guard.key, mutator);
          return true;
        },
        backend.kind === "worker" ? backend.modulePath : undefined,
      );
    } catch (error) {
      throw storageError("write the keychain credential", error);
    }
  }

  /**
   * Confirm a native write that has already landed.
   *
   * The keyring has no transaction to roll back, so a lost lock here cannot undo
   * the value. What it can do is refuse to report success: the section was no
   * longer exclusive, and the caller must not treat the result as the commit it
   * asked for.
   */
  private async confirmAfterWrite(mutator: LockedMutator): Promise<void> {
    try {
      await mutator.assertOwned();
    } catch {
      throw storageError(
        "confirm the keychain write",
        new Error(
          "the credential lock was lost after the keychain write landed; the write is not reported as committed",
        ),
      );
    }
  }

  /**
   * Clear both copies in one transaction, fallback first, and drop the claim.
   *
   * A read prefers the keychain, so a partial failure must never leave a key that
   * still *reads back* after being reported as cleared. The fallback delete runs
   * first inside the section: a failure there leaves the keychain untouched, so
   * the session survives whole. The marker is removed only after the keychain
   * delete is confirmed, so it never claims a session that is gone — and never
   * releases ownership of one that is not.
   */
  async delete(key: string): Promise<void> {
    const backend = await this.backend();
    if (!backend) {
      await this.assertReachable(key);
      try {
        await this.fallback.delete(key);
      } catch (error) {
        throw storageError("Failed to delete file credential", error);
      }
      return;
    }
    try {
      await this.withLock(
        async (mutator) => {
          if (isUnderLockStore(this.fallback)) {
            // One transaction: the file copy is retired and the keychain entry
            // deleted under the same lock section.
            await this.fallback.deleteUnderLock(key, mutator);
          } else {
            // An injected store that does not expose the locked operations. It
            // does not take this lock either, so calling it here is safe.
            await this.fallback.delete(key);
          }
          await mutator.assertOwned();
          await this.removeKey(backend, this.account(key), mutator);
          await this.confirmAfterWrite(mutator);
          await this.disownKey(key, mutator);
        },
        backend.kind === "worker" ? backend.modulePath : undefined,
      );
    } catch (error) {
      throw storageError("Failed to delete keychain credential", error);
    }
  }
}

type KeychainBackend =
  | { kind: "worker"; modulePath: string }
  | { kind: "in-process"; keyring: KeyringModule };

/**
 * The installed native module's path, or null when it is not installed.
 *
 * Only a real install counts: a path that does not sit under a `node_modules`
 * directory is a runtime's own fetch cache (Bun resolves and downloads bare
 * specifiers on demand), and handing that to the worker would be a module the
 * project does not depend on. Null means "run in this process", which is also
 * what an injected test double needs.
 */
export function resolveKeychainModule(): string | null {
  let resolved: string;
  try {
    resolved = createRequire(import.meta.url).resolve("@napi-rs/keyring");
  } catch {
    return null;
  }
  return resolved.split(sep).includes("node_modules") ? resolved : null;
}

/**
 * A mutator for the retirement that runs *before* the section, for an injected
 * fallback that cannot take the lock. Those calls are plain store calls: the
 * mutator's own operations are never used through it.
 */
const previewMutator: LockedMutator = {
  rename: async () => {
    throw new Error("no lock owner in a pre-section retirement");
  },
  unlink: async () => {
    throw new Error("no lock owner in a pre-section retirement");
  },
  fsyncDir: async () => {},
  assertOwned: async () => {},
};

function createFileStore(options?: CreateStoreOptions): FileCredentialStore {
  const environment = environmentName(options);
  const filePath = resolve(
    options?.filePath ?? defaultCredentialFilePath(environment),
  );
  return new FileCredentialStore(filePath, {
    lockPath: options?.lockPath,
    lockTimeoutMs: options?.lockTimeoutMs,
    authorityPath: options?.authorityPath,
  });
}

export function createCredentialStore(
  kind: StorageKind,
  options?: CreateStoreOptions,
): CredentialStore {
  if (kind === "memory") return new MemoryCredentialStore();
  if (kind === "file") return createFileStore(options);

  const environment = environmentName(options);
  const filePath = resolve(
    options?.filePath ?? defaultCredentialFilePath(environment),
  );
  const lockPath = resolve(options?.lockPath ?? `${filePath}${LOCK_SUFFIX}`);
  const authorityPath = resolve(
    options?.authorityPath ?? backendAuthorityPath(filePath),
  );
  const fallback = createFileStore({
    ...options,
    filePath,
    lockPath,
    authorityPath,
  });
  const service = options?.keychainService ?? "clerk-cli-auth";
  return new KeychainCredentialStore(service, environment, fallback, {
    lockPath,
    lockTimeoutMs: options?.lockTimeoutMs,
    mutationTimeoutMs: options?.mutationTimeoutMs,
    keychainModulePath: options?.keychainModulePath,
    authorityPath,
    keychainInWorker: options?.keychainInWorker,
  });
}
