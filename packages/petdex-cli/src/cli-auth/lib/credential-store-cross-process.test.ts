/**
 * The store's guarantees across real processes.
 *
 * Every other store test runs in one process, where the process-local mutex is
 * part of the answer. These spawn children: a login, a refresh and a logout in
 * different CLIs is the shape the store exists for, and it is the one the lock
 * file alone has to serialize.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STORE = join(import.meta.dir, "credential-store.ts");

let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "petdex-store-procs-"));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

interface RunResult {
  exitCode: number | null;
  output: string;
}

/** Write a child script into the temp directory and run it to completion. */
async function runChild(
  script: string,
  args: string[],
  options: { timeoutMs?: number } = {},
): Promise<RunResult> {
  const path = join(directory, `child-${Bun.randomUUIDv7()}.ts`);
  await writeFile(
    path,
    script.replace("__STORE__", JSON.stringify(STORE)),
  );
  const child = Bun.spawn({
    cmd: [process.execPath, path, ...args],
    cwd: directory,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(
    () => child.kill("SIGKILL"),
    options.timeoutMs ?? 30_000,
  );
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  return { exitCode: child.exitCode, output: stdout + stderr };
}

/** A writer that commits a whole session, many times, as one account. */
const WRITER = `
import { createCredentialStore } from __STORE__;

const [filePath, account, rounds, timeout] = process.argv.slice(2);
const store = createCredentialStore("file", {
  filePath,
  lockTimeoutMs: timeout ? Number(timeout) : undefined,
});
for (let i = 0; i < Number(rounds); i++) {
  await store.set(
    "petdex-session",
    JSON.stringify({
      v: 2,
      generation: account + "-" + i,
      tokens: { accessToken: "tok-" + account + "-" + i, expiresAt: Date.now() + 3_600_000 },
      user: { sub: "user_" + account },
    }),
  );
}
`;

/** A reader that reports every torn or mismatched record it ever sees. */
const READER = `
import { createCredentialStore } from __STORE__;

const [filePath, rounds] = process.argv.slice(2);
const store = createCredentialStore("file", { filePath });
const problems: string[] = [];
for (let i = 0; i < Number(rounds); i++) {
  const raw = await store.get("petdex-session");
  if (raw === null) continue;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    problems.push("unreadable record");
    continue;
  }
  const tokenAccount = String(parsed.tokens?.accessToken ?? "").split("-")[1];
  const userAccount = String(parsed.user?.sub ?? "").replace("user_", "");
  if (tokenAccount !== userAccount) {
    problems.push("paired " + tokenAccount + " with " + userAccount);
  }
  if (!String(parsed.generation ?? "").startsWith(tokenAccount)) {
    problems.push("generation " + parsed.generation + " with " + tokenAccount);
  }
}
if (problems.length > 0) {
  console.error("PROBLEMS " + JSON.stringify(problems.slice(0, 5)));
  process.exitCode = 1;
}
console.error("READS-DONE");
`;

describe("credential store across processes", () => {
  test("concurrent writers never leave a mixed session or a torn file", async () => {
    const filePath = join(directory, "raced.json");
    const rounds = 12;

    const writer = (account: string) =>
      runChild(WRITER, [filePath, account, String(rounds)]);
    const reader = runChild(READER, [filePath, "400"]);

    const results = await Promise.all([
      writer("A"),
      writer("B"),
      writer("C"),
      reader,
    ]);
    for (const result of results) {
      expect(result.exitCode, result.output).toBe(0);
    }

    // Whoever wrote last, the record it left is one account's whole session.
    const file = JSON.parse(await Bun.file(filePath).text()) as Record<
      string,
      string
    >;
    const final = JSON.parse(file["petdex-session"]) as {
      generation: string;
      tokens: { accessToken: string };
      user: { sub: string };
    };
    const tokenAccount = final.tokens.accessToken.split("-")[1];
    expect(final.user.sub).toBe(`user_${tokenAccount}`);
    expect(final.generation.startsWith(`${tokenAccount}-`)).toBe(true);

    // No writer left a temporary file behind. The lock file itself is the
    // kernel lock's target and stays; its existence is not the lock.
    const leftovers = (await readdir(directory)).filter((name) =>
      name.endsWith(".tmp"),
    );
    expect(leftovers).toEqual([]);
  }, 60_000);

  test("a lock file left by a dead process does not block another process", async () => {
    const filePath = join(directory, "stale-lock.json");
    // What a killed CLI leaves behind: a lock file, and nothing holding it. The
    // kernel lock is not the file's existence, so no recovery is needed.
    await writeFile(`${filePath}.lock`, "999999999:dead-holder\n");

    const started = Date.now();
    const result = await runChild(WRITER, [filePath, "A", "1"]);

    expect(result.exitCode, result.output).toBe(0);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(await Bun.file(filePath).exists()).toBe(true);
  }, 30_000);

  test("a lock another process holds refuses the write instead of taking over", async () => {
    const filePath = join(directory, "live-lock.json");

    // Hold the lock from a real second process, and point the writer at the same
    // path with a short timeout. The kernel is what makes this exclusive: the
    // holder's pid and the file's mtime are not evidence either way.
    const script = join(directory, `holder-${Bun.randomUUIDv7()}.ts`);
    const ready = `${script}.ready`;
    await writeFile(
      script,
      `
import { writeFileSync } from "node:fs";
import { withCredentialLock } from ${JSON.stringify(STORE.replace("credential-store", "credential-lock"))};

const [lockPath, holdMs, readyPath] = process.argv.slice(2);
await withCredentialLock({ lockPath }, async (mutator) => {
  writeFileSync(readyPath, "held");
  await Bun.sleep(Number(holdMs));
  await mutator.assertOwned();
});
`,
    );
    const holder = Bun.spawn({
      cmd: [process.execPath, script, `${filePath}.lock`, "4000", ready],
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
    try {
      const result = await runChild(WRITER, [filePath, "A", "1", "200"]);

      expect(result.exitCode).not.toBe(0);
      expect(result.output).toContain("busy");
      expect(await Bun.file(filePath).exists()).toBe(false);
    } finally {
      holder.kill("SIGKILL");
      await holder.exited;
    }
  }, 30_000);

  test("a holder killed with SIGKILL releases the lock for the next process", async () => {
    const filePath = join(directory, "sigkill-lock.json");
    const script = join(directory, `holder-${Bun.randomUUIDv7()}.ts`);
    const ready = `${script}.ready`;
    await writeFile(
      script,
      `
import { writeFileSync } from "node:fs";
import { withCredentialLock } from ${JSON.stringify(STORE.replace("credential-store", "credential-lock"))};

const [lockPath, holdMs, readyPath] = process.argv.slice(2);
await withCredentialLock({ lockPath }, async (mutator) => {
  writeFileSync(readyPath, "held");
  await Bun.sleep(Number(holdMs));
  await mutator.assertOwned();
});
`,
    );
    const holder = Bun.spawn({
      cmd: [
        process.execPath,
        script,
        `${filePath}.lock`,
        "30000",
        ready,
      ],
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

    // Refused while the holder lives...
    const blocked = await runChild(WRITER, [filePath, "A", "1", "200"]);
    expect(blocked.exitCode).not.toBe(0);

    // ...and accepted immediately after it is killed, with no stale threshold
    // to wait out and no lock file to repair.
    holder.kill("SIGKILL");
    await holder.exited;
    const started = Date.now();
    const after = await runChild(WRITER, [filePath, "B", "1", "5000"]);
    expect(after.exitCode, after.output).toBe(0);
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 40_000);
});
