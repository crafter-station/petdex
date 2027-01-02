import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import * as p from "@clack/prompts";
import JSZip from "jszip";
import pc from "picocolors";

import pkg from "../package.json";
import { isTrustedAssetUrl } from "../src/asset-hosts.js";
import { resolveAuthConfig } from "../src/auth-config.js";
import {
  accountLabel,
  describeAuthFailure,
  describeLoginFailure,
  type SavedSessionSummary,
} from "../src/cli-auth/cli-messages.js";
import { ClerkCliAuth } from "../src/cli-auth/index.js";
import {
  collectionRequest,
  confirmCollectionMutation,
  hasBooleanFlag,
  MAX_COLLECTION_PETS,
  overCollectionPetLimit,
  parseCollectionArgs,
  readApprovedPetCount,
  readCollectionList,
} from "../src/collections.js";
import {
  parseImageDims,
  readEditMetadataAsset,
  readEditSpriteAsset,
  readEditZipAsset,
} from "../src/edit-assets.js";
import {
  fetchManifest as fetchCatalogManifest,
  type ManifestPet,
} from "../src/manifest.js";
import {
  emit,
  getStatus,
  maybeShowFirstRunNotice,
  setEnabled,
} from "../src/telemetry.js";

// ─── config ────────────────────────────────────────────────────────────────
const PETDEX_URL = process.env.PETDEX_URL ?? "https://petdex.dev";
const PETDEX_REFERER = `${PETDEX_URL.replace(/\/+$/, "")}/`;
const DOWNLOAD_URL = `${PETDEX_URL.replace(/\/+$/, "")}/download`;

// Every command the desktop app absorbed. Value is the sentence that
// replaces it, so the user learns where the capability went instead of
// hunting for a flag that no longer exists.
const DESKTOP_START_REDIRECT =
  "The desktop app runs on its own. Launch Petdex from Applications.";
const DESKTOP_STOP_REDIRECT = "Quit Petdex from its menu bar icon to stop it.";

const RETIRED_COMMANDS = new Map<string, string>([
  // Desktop Settings → Agents:
  // packages/petdex-desktop-native/src/settings_view.zig (`agentsSection`).
  ["init", "The desktop app installs its own agent hooks from Settings."],
  ["up", DESKTOP_START_REDIRECT],
  ["start", DESKTOP_START_REDIRECT],
  ["restart", DESKTOP_START_REDIRECT],
  ["down", DESKTOP_STOP_REDIRECT],
  ["stop", DESKTOP_STOP_REDIRECT],
  ["toggle", "Toggle the mascot from the Petdex menu bar icon."],
  ["desktop", "The desktop app manages its own lifecycle."],
  ["select", "Select pets from the Petdex desktop app."],
  ["update", "The desktop app updates itself automatically."],
  // Desktop Settings → Agents:
  // packages/petdex-desktop-native/src/settings_view.zig (`agentsSection`).
  // This view renders agent/hook status and the Install/Update actions.
  ["doctor", "Petdex Settings shows agent and hook status directly."],
  ["hooks", "Install agent hooks from Petdex Settings, one click per agent."],
]);
let _auth: ClerkCliAuth | null = null;
async function getAuth({
  warnOnFallback = true,
}: {
  warnOnFallback?: boolean;
} = {}): Promise<ClerkCliAuth> {
  if (_auth) return _auth;
  const cfg = await resolveAuthConfig({
    petdexUrl: PETDEX_URL,
    warnOnFallback,
  });
  _auth = new ClerkCliAuth({
    clientId: cfg.clientId,
    issuer: cfg.issuer,
    scopes: cfg.scopes,
    storage: "keychain",
    keychainService: "petdex-cli",
  });
  return _auth;
}

const VERSION = pkg.version;

// ─── entrypoint ────────────────────────────────────────────────────────────
// Called at the bottom of the file.
async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  // Hot path: `petdex bubble <event>` runs from agent hooks on every
  // tool call. We bypass the help/notice/telemetry pipeline so the
  // Node startup is the only overhead — no extra fs reads, no
  // banner logic. Anything else here would multiply across the
  // 20-50 hooks/min an active session generates.
  if (cmd === "bubble") {
    const { runBubble } = await import("../src/hooks/bubble-runner");
    await runBubble(args.slice(1));
    return;
  }

  // `petdex mcp-server` is also a hot path run as a subprocess by
  // Antigravity. Any stdout output (telemetry notice, help text)
  // before the client sends `initialize` breaks the MCP handshake.
  if (cmd === "mcp-server") {
    const { runMcpServer } = await import("../src/hooks/mcp-server.js");
    await runMcpServer();
    return;
  }

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return;
  }

  // Retired in v1: the desktop app owns its own lifecycle, updates, and
  // hook installation now. These names stay in the dispatcher because
  // slash commands already written to users' agent config invoke
  // `petdex up|down|doctor|hooks status`, and the download page still
  // prints `npx petdex init`. A bare "Unknown command" there reads like
  // a broken CLI; the pointer to the app is the actual fix.
  if (RETIRED_COMMANDS.has(cmd)) {
    printRetired(cmd);
    return;
  }

  // Meta commands must produce machine-readable output. `petdex --version`
  // is parsed by package managers and CI scripts; the multi-line telemetry
  // notice would corrupt that. `telemetry on|off|status` manages the
  // notice itself, so triggering it there creates a confusing UX. The
  // notice still fires on the first real command (install / submit).
  const META_COMMANDS = new Set(["version", "--version", "-v", "telemetry"]);
  const machineReadableCollection =
    cmd === "collection" && hasBooleanFlag(args, "--json");
  if (!META_COMMANDS.has(cmd) && !machineReadableCollection) {
    maybeShowFirstRunNotice();
  }

  switch (cmd) {
    case "login":
      await cmdLogin();
      break;
    case "logout":
      await cmdLogout();
      break;
    case "whoami":
      await cmdWhoami();
      break;
    case "submit":
      await cmdSubmit(args.slice(1));
      break;
    case "edit":
      await cmdEdit(args.slice(1));
      break;
    case "collection":
      await cmdCollection(args.slice(1));
      break;
    case "install":
      await cmdInstall(args.slice(1));
      break;
    case "list":
      await cmdList();
      break;
    case "telemetry":
      cmdTelemetry(args.slice(1));
      break;
    case "version":
    case "--version":
    case "-v":
      console.log(VERSION);
      break;
    default:
      console.error(pc.red(`Unknown command: ${cmd}`));
      printHelp();
      process.exit(1);
  }
}

function printRetired(cmd: string): void {
  const detail = RETIRED_COMMANDS.get(cmd) ?? "";
  console.error(
    [
      "",
      `  ${pc.yellow("!")} ${pc.bold(`petdex ${cmd}`)} was removed in v${VERSION.split(".")[0]}.`,
      "",
      `  ${detail}`,
      `  Get the app: ${pc.underline(DOWNLOAD_URL)}`,
      "",
      `  This CLI now manages the pet catalog: ${pc.cyan("petdex list")}, ${pc.cyan("petdex install <slug>")}.`,
      "",
    ].join("\n"),
  );
}

function printHelp() {
  const c = pc.cyan;
  const dim = pc.dim;
  console.log(
    [
      "",
      `  ${pc.bold(pc.magenta("petdex"))} ${dim(VERSION)} ${dim("Codex pet gallery CLI")}`,
      "",
      `  ${c("Usage")}`,
      `    petdex <command> [args]`,
      "",
      `  ${c("Commands")}`,
      `    ${pc.bold("list")}               List approved pets`,
      `    ${pc.bold("install")} <slug...>  Install one or more pets into ~/.petdex/pets and ~/.codex/pets`,
      `    ${pc.bold("login")}              Sign in with Clerk OAuth`,
      `    ${pc.bold("logout")}             Clear stored credentials`,
      `    ${pc.bold("whoami")}             Show signed-in user`,
      `    ${pc.bold("submit")} <path>      Submit a pet folder, zip, or parent of pets (bulk)`,
      `    ${pc.bold("edit")} <slug>        Edit a pet you own (--desc, --displayName, --sprite, --meta, --zip)`,
      `    ${pc.bold("collection")} <cmd>  Manage collections (list/create/edit/delete; id or slug)`,
      `    ${pc.bold("telemetry")} [on|off|status]  Manage anonymous usage telemetry`,
      `    ${pc.bold("version")}            Print the CLI version`,
      "",
      `  ${c("Examples")}`,
      `    ${dim("$")} petdex list                            ${dim("# browse the gallery")}`,
      `    ${dim("$")} petdex install boba                    ${dim("# install a pet by slug")}`,
      `    ${dim("$")} petdex install boba doraemon mochi     ${dim("# install several at once")}`,
      `    ${dim("$")} petdex login`,
      `    ${dim("$")} petdex submit ~/.codex/pets/boba       ${dim("# single folder")}`,
      "",
      `  ${dim("The desktop mascot is now the Petdex app: it installs agent hooks")}`,
      `  ${dim("from Settings and updates itself.")} ${pc.underline(DOWNLOAD_URL)}`,
      "",
      `  ${dim("Gallery & docs:")} ${pc.underline(PETDEX_URL)}`,
      "",
    ].join("\n"),
  );
}

// ─── commands ──────────────────────────────────────────────────────────────

/**
 * What the store held when a login failed, for the message that has to say
 * what survived it. Read from the saved records — never from the network.
 * Only the failures that leave the store untouched use it;
 * `describeLoginFailure` says so per code, and `describeSavedSession` says
 * what the two records can and cannot support.
 */
async function previousSessionSummary(
  auth: ClerkCliAuth,
): Promise<SavedSessionSummary> {
  const summary = await auth.describeSavedSession();
  // The label is a provider claim (`email`, `username` or `sub`) and this
  // summary is read only to be printed, so it goes through the display rule
  // here. The stored bytes and the session-state decision are untouched.
  return { ...summary, label: displayString(summary.label) ?? undefined };
}

async function cmdLogin() {
  p.intro(pc.bgMagenta(pc.white(" petdex login ")));
  const s = p.spinner();
  s.start("Opening your browser to sign in with Clerk");
  let auth: ClerkCliAuth | undefined;
  try {
    auth = await getAuth();
    const { user } = await auth.login();
    const label = displayString(accountLabel(user)) ?? "unknown";
    s.stop(`${pc.green("✓ ")}Signed in as ${pc.cyan(label)}`);
    p.outro(
      `Try ${pc.cyan("petdex submit ~/.codex/pets")} to share your pets.`,
    );
  } catch (err) {
    s.stop(pc.red("× login failed"));
    // Where the login failed decides which account the CLI now acts as, and
    // the message must not claim more than the write sequence allows: a
    // profile failure leaves the store untouched, a credential-write failure
    // can leave it half saved. `describeLoginFailure` carries that split and
    // reads this label only for the cases where it holds.
    const previous = auth ? await previousSessionSummary(auth) : undefined;
    throw new Error(describeLoginFailure(err, previous));
  }
}

/**
 * Report a collection command failure and exit. In --json mode the message
 * goes to stderr so stdout stays parseable as JSON; clack writes to stdout,
 * which would corrupt machine output.
 */
function failCollection(message: string, json: boolean): never {
  if (json) process.stderr.write(`${message}\n`);
  else p.cancel(message);
  process.exit(1);
}

async function cmdCollection(args: string[]): Promise<void> {
  let parsed: ReturnType<typeof parseCollectionArgs>;
  try {
    parsed = parseCollectionArgs(args);
  } catch (error) {
    const code = error instanceof Error ? error.message : "usage";
    const message =
      code === "missing_collection"
        ? "Missing collection id or slug."
        : code === "missing_title"
          ? "Create requires --title."
          : code === "nothing_to_update"
            ? "Nothing to edit. Provide at least one flag."
            : code === "empty_pets"
              ? "Empty --pets list. Provide at least one slug, or omit --pets to keep the current members."
              : code === "pet_slug"
                ? "Invalid pet slug in --pets."
                : code === "cover_pet_slug"
                  ? "Invalid pet slug in --cover."
                  : code === "cover_without_pets"
                    ? "Create with --cover also needs --pets including the cover slug, or --all-approved."
                    : code === "cover_not_in_pets"
                      ? "The --cover slug must also appear in --pets."
                      : code === "collection_pet_limit"
                        ? // --all-approved is mutually exclusive with an
                          // explicit --pets list, and this code is only raised
                          // for one, so telling the caller to remove the flag
                          // would point at something they cannot have set.
                          `A create can hold at most ${MAX_COLLECTION_PETS} pets. Pass a subset with --pets.`
                        : `Usage: petdex collection list|create|edit|delete`;
    failCollection(message, hasBooleanFlag(args, "--json"));
  }
  const { action, ref, json } = parsed;
  // Argument checks come before the network so a missing --yes is reported as
  // itself rather than as a sign-in problem the caller cannot act on.
  if (action === "delete" && !parsed.yes) {
    failCollection("Deletion requires --yes.", json);
  }
  const notSignedIn = `Not signed in. Run ${json ? "petdex login" : pc.cyan("petdex login")}.`;
  let token: string;
  try {
    const accessToken = await (await getAuth()).getAccessToken();
    if (!accessToken) failCollection(notSignedIn, json);
    token = accessToken;
  } catch (error) {
    // An expired session, an unreadable store and missing credentials have
    // different fixes; only the last one is "not signed in".
    failCollection(authFailureMessage(error), json);
  }
  // Every request below can throw (404, 429, a network failure). Letting it
  // reach main().catch() would print through clack to stdout, which is the
  // stream a --json caller is parsing. Route failures through failCollection.
  try {
    if (action === "list") {
      const result = await collectionRequest(PETDEX_URL, token, "GET", null);
      // The shape guard runs before the --json passthrough, not after it. A
      // `--json` caller reads the exit code and the body together, and printing
      // `{"collections":"nope"}` with exit 0 is the same false success the
      // table path refuses — the two branches must not disagree about what a
      // valid response is.
      const collections = readCollectionList(result);
      if (json) {
        console.log(JSON.stringify(result));
        return;
      }
      for (const c of collections) {
        console.log(
          `${c.slug}\t${c.title}\t${Array.isArray(c.petSlugs) ? c.petSlugs.length : 0} pets`,
        );
      }
      return;
    }
    if (action === "delete") {
      confirmCollectionMutation(
        await collectionRequest(PETDEX_URL, token, "DELETE", ref),
        "deleted",
      );
      if (json) console.log(JSON.stringify({ ok: true }));
      else console.log(`${pc.green("✓")} Collection deleted`);
      return;
    }
    if (parsed.allApproved) {
      const approvedResult = (await collectionRequest(
        PETDEX_URL,
        token,
        "GET",
        null,
        undefined,
        "?includeApprovedPetCount=1",
      )) as { approvedPetCount?: unknown };
      const approved = readApprovedPetCount(approvedResult.approvedPetCount);
      if (!approved.ok) {
        if (approved.reason === "empty_approved_pets") {
          failCollection(
            "No approved pets to select. --all-approved would set an empty member list, so it was not sent. Approve a pet first, or set members with --pets.",
            json,
          );
        }
        throw new Error("invalid approved pets response");
      }
      // The cap bounds growth, so only a create can be judged from the
      // approved count alone. An edit depends on what the collection already
      // stores: a row that predates the cap, or one that already holds every
      // approved pet, stays editable. Share the predicate with the argument
      // parser so both gates agree.
      // Only a create reaches this: overCollectionPetLimit returns false for an
      // edit, which has to be judged against the stored members. So the message
      // describes a create, and says "cannot be created with" rather than
      // restating a flat cap the stored row may already exceed.
      if (overCollectionPetLimit(action, approved.count)) {
        failCollection(
          // --all-approved wins over an explicit --pets list and replaces it
          // server-side, so a caller who passed both has to drop the flag —
          // telling them to "use --pets" points at one they may already have
          // given, and which is being ignored.
          `--all-approved found ${approved.count} approved pets, and a new collection can hold at most ${MAX_COLLECTION_PETS}. Drop --all-approved and pass a subset with --pets instead.`,
          json,
        );
      }
    }
    const body: Record<string, unknown> = {};
    if (parsed.title !== null) body.title = parsed.title;
    if (parsed.description !== null) body.description = parsed.description;
    if (parsed.petSlugs !== null) body.petSlugs = parsed.petSlugs;
    if (parsed.coverPetSlug !== null) body.coverPetSlug = parsed.coverPetSlug;
    if (parsed.externalUrl !== null) body.externalUrl = parsed.externalUrl;
    if (parsed.allApproved) body.allApproved = true;
    const result = await collectionRequest(
      PETDEX_URL,
      token,
      action === "create" ? "POST" : "PATCH",
      ref,
      body,
    );
    confirmCollectionMutation(
      result,
      action === "create" ? "created" : "updated",
    );
    if (json) console.log(JSON.stringify(result));
    else
      console.log(
        `${pc.green("✓")} Collection ${action === "create" ? "created" : "updated"}`,
      );
  } catch (error) {
    failCollection(
      error instanceof Error ? error.message : String(error),
      json,
    );
  }
}

async function cmdLogout() {
  const auth = await getAuth({ warnOnFallback: false });
  await auth.logout();
  console.log(`${pc.green("✓ ")}Signed out`);
}

async function cmdWhoami() {
  try {
    const auth = await getAuth();
    const me = await auth.whoami();
    if (!me) {
      p.cancel(`Not signed in. Run ${pc.cyan("petdex login")}.`);
      process.exit(1);
    }
    const name = [displayString(me.given_name), displayString(me.family_name)]
      .filter(Boolean)
      .join(" ");
    // Every line here is a provider claim and goes through `displayString`.
    // `sub` is the one a profile cannot lack, but "present" is not
    // "printable": the shape rule only requires a non-empty string, and a
    // provider can send one made of control characters. The rest are never
    // inspected at all, so printing them raw showed `[object Object]` for an
    // object claim, `true` for a boolean, and — for `""` or `[]` — a blank
    // line that reads like a label with its value missing rather than "not
    // set". Control characters are the same class of problem one step worse:
    // an ESC sequence lets the value repaint the panel, move the cursor or
    // erase the line above it.
    p.note(
      [
        `${pc.dim("user:    ")}${displayString(me.sub) ?? "—"}`,
        `${pc.dim("email:   ")}${displayString(me.email) ?? "—"}`,
        `${pc.dim("name:    ")}${name || "—"}`,
        `${pc.dim("username:")}${displayString(me.preferred_username) ?? "—"}`,
      ].join("\n"),
      "Signed in",
    );
  } catch (error) {
    // A locked keychain, a profile endpoint outage and an expired session are
    // different problems with different fixes; collapsing them into "not
    // signed in" hides the one thing the reader could act on.
    p.cancel(authFailureMessage(error));
    process.exit(1);
  }
}

/**
 * Describe why a command could not use the saved session, with the terminal
 * pointing at the commands that fix it.
 */
function authFailureMessage(error: unknown): string {
  const message = describeAuthFailure(error);
  if (message === "Not signed in.") {
    return `Not signed in. Run ${pc.cyan("petdex login")}.`;
  }
  return message
    .replaceAll("petdex login", pc.cyan("petdex login"))
    .replaceAll("petdex logout", pc.cyan("petdex logout"));
}

function parseSpriteVersionNumber(petJson: Record<string, unknown>): 1 | 2 {
  const value = petJson.spriteVersionNumber;
  if (value === undefined || value === 1) return 1;
  if (value === 2) return 2;
  throw new Error("spriteVersionNumber must be omitted, 1, or 2");
}

async function installOne(pet: ManifestPet): Promise<void> {
  const slug = pet.slug;
  // Belt-and-braces: server-side validation already enforces the host
  // allowlist on submission, but a legacy/compromised approved row
  // could still slip a non-allowlisted URL into /api/manifest. Refuse
  // to download bytes from anything outside the trusted asset origins.
  if (
    !isTrustedAssetUrl(pet.spritesheetUrl) ||
    !isTrustedAssetUrl(pet.petJsonUrl)
  ) {
    throw new Error(
      `untrusted asset host for ${slug} (admin needs to re-upload)`,
    );
  }

  // Multi-target: ~/.petdex/pets and ~/.codex/pets so both Petdex
  // Desktop and Codex Desktop see the pet immediately.
  const petdexDir = path.join(homedir(), ".petdex", "pets", slug);
  const codexDir = path.join(homedir(), ".codex", "pets", slug);
  await Promise.all([
    mkdir(petdexDir, { recursive: true }),
    mkdir(codexDir, { recursive: true }),
  ]);

  const ext = pet.spritesheetUrl.endsWith(".png") ? "png" : "webp";
  // Validate response status before reading the body so a 404/500
  // doesn't silently land HTML inside pet.json or spritesheet.*.
  const fetchOrThrow = async (url: string): Promise<ArrayBuffer> => {
    const res = await fetch(url, { headers: { Referer: PETDEX_REFERER } });
    if (!res.ok) {
      throw new Error(`download ${url} -> ${res.status} ${res.statusText}`);
    }
    return res.arrayBuffer();
  };
  const [petJson, spritesheet] = await Promise.all([
    fetchOrThrow(pet.petJsonUrl),
    fetchOrThrow(pet.spritesheetUrl),
  ]);
  await Promise.all([
    writeFile(path.join(petdexDir, "pet.json"), Buffer.from(petJson)),
    writeFile(
      path.join(petdexDir, `spritesheet.${ext}`),
      Buffer.from(spritesheet),
    ),
    writeFile(path.join(codexDir, "pet.json"), Buffer.from(petJson)),
    writeFile(
      path.join(codexDir, `spritesheet.${ext}`),
      Buffer.from(spritesheet),
    ),
  ]);

  // Fire-and-forget install metric so the gallery counter ticks up.
  void fetch(`${PETDEX_URL}/install/${slug}`, { method: "GET" }).catch(
    () => {},
  );
}

async function cmdInstall(args: string[]) {
  const first = args[0];
  if (!first) {
    p.cancel(`Usage: ${pc.cyan("petdex install <slug> [slug...]")}`);
    process.exit(1);
  }
  // "desktop" is not a pet slug. It used to download the desktop binary,
  // which the self-updating app replaced. Treating it as a slug would
  // send the user to a confusing "no pets matched" instead.
  if (first === "desktop") {
    printRetired("desktop");
    return;
  }

  // Dedupe slugs so a user pasting a long list with a repeat does not
  // pay double bandwidth or get a confusing "installed twice" log line.
  const slugs = Array.from(new Set(args));

  const s = p.spinner();
  s.start(
    slugs.length === 1
      ? `Resolving ${slugs[0]}`
      : `Resolving ${slugs.length} pets`,
  );

  let manifest: ManifestPet[];
  try {
    manifest = await fetchCatalogManifest(PETDEX_URL);
  } catch (err) {
    s.stop(pc.red("manifest failed"));
    throw err;
  }

  const found: ManifestPet[] = [];
  const missing: string[] = [];
  for (const slug of slugs) {
    const hit = manifest.find((m) => m.slug === slug);
    if (hit) found.push(hit);
    else missing.push(slug);
  }

  if (found.length === 0) {
    s.stop(pc.red("none found"));
    p.cancel(
      `No pets matched. Try ${pc.cyan("petdex list")} to see what's available.`,
    );
    process.exit(1);
  }

  // Cross-platform install implemented in Node. Earlier versions piped a
  // POSIX shell script through `sh`, which crashed on Windows where there
  // is no `sh` (#10 from kayotimoteo). We resolve asset URLs from
  // /api/manifest and write files ourselves so it works identically on
  // macOS, Linux, and Windows.
  const installed: string[] = [];
  const failed: Array<{ slug: string; reason: string }> = [];
  for (let i = 0; i < found.length; i++) {
    const pet = found[i];
    s.message(
      found.length === 1
        ? `Downloading ${pet.slug}`
        : `Downloading ${pet.slug} (${i + 1}/${found.length})`,
    );
    try {
      await installOne(pet);
      installed.push(pet.displayName);
    } catch (err) {
      failed.push({
        slug: pet.slug,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (installed.length === found.length) {
    s.stop(
      installed.length === 1
        ? `Installed ${pc.cyan(installed[0])}`
        : `Installed ${pc.cyan(installed.length)} pets`,
    );
  } else if (installed.length > 0) {
    s.stop(
      `Installed ${pc.cyan(installed.length)} of ${found.length} (${pc.red(`${failed.length} failed`)})`,
    );
  } else {
    s.stop(pc.red("all failed"));
  }

  const lines: string[] = [];
  if (installed.length > 0) {
    lines.push("Paths:");
    lines.push(`  ${pc.dim("~/.petdex/pets/")} (Petdex Desktop)`);
    lines.push(`  ${pc.dim("~/.codex/pets/")} (Codex Desktop)`);
    lines.push("");
    lines.push("Activate in Petdex Desktop: right-click the mascot.");
    lines.push("Activate in Codex Desktop:");
    lines.push(`  ${pc.cyan("Settings -> Appearance -> Pets")}`);
  }
  if (missing.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(pc.yellow(`Skipped (slug not found):`));
    for (const slug of missing) lines.push(`  ${slug}`);
  }
  if (failed.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(pc.red(`Failed:`));
    for (const f of failed) lines.push(`  ${f.slug}: ${f.reason}`);
  }
  if (lines.length > 0) p.note(lines.join("\n"), "Next steps");

  if (failed.length > 0 && installed.length === 0) {
    process.exit(1);
  }
}

async function cmdList() {
  const s = p.spinner();
  s.start("Fetching gallery");
  let data: ManifestPet[];
  try {
    data = await fetchCatalogManifest(PETDEX_URL);
  } catch (error) {
    s.stop(pc.red("failed"));
    throw error;
  }
  s.stop(`${data.length} pets`);

  const lines = data.map((pet) => {
    const tag = pet.submittedBy ? pc.dim(` by ${pet.submittedBy}`) : "";
    return `  ${pc.cyan(pet.slug.padEnd(26))} ${pet.displayName}${tag}`;
  });
  console.log(lines.join("\n"));
  console.log(
    `\n${pc.dim("Install with")} ${pc.cyan("petdex install <slug>")}\n${pc.dim("Browse:")} ${pc.underline(PETDEX_URL)}`,
  );
}

const LICENSE_CHOICES = [
  { value: "cc0", label: "CC0 — public domain, no credit needed" },
  { value: "cc-by", label: "CC BY — any use, with credit" },
  { value: "cc-by-sa", label: "CC BY-SA — any use, credit, share alike" },
  { value: "cc-by-nc", label: "CC BY-NC — non-commercial only, with credit" },
  { value: "all-rights-reserved", label: "All rights reserved — ask me first" },
] as const;

type LicenseChoice = (typeof LICENSE_CHOICES)[number]["value"];

function parseLicenseFlag(args: string[]): string | null {
  const inline = args.find((a) => a.startsWith("--license="));
  if (inline) return inline.slice("--license=".length);
  const i = args.indexOf("--license");
  return i >= 0 ? (args[i + 1] ?? "") : null;
}

/**
 * Report a submit failure that must reach scripts and exit. clack's `cancel`
 * writes to stdout, which is where the successful-submission summary goes; a
 * no-terminal failure is an error, so it goes to stderr like the other
 * non-interactive error paths.
 */
function failSubmit(message: string): never {
  p.cancel(message, { output: process.stderr });
  process.exit(1);
}

async function cmdSubmit(args: string[]) {
  const positionals = args.filter((a) => !a.startsWith("--"));
  const target = positionals[0];
  if (!target) {
    p.cancel(
      `Usage: ${pc.cyan("petdex submit <path> [--license <id>] [--force]")}`,
    );
    process.exit(1);
  }

  // Pet artwork belongs to whoever drew it, so every submission has to say
  // what others may do with it. Asked up front to fail before uploading.
  const licenseFlag = parseLicenseFlag(args);
  let license: LicenseChoice;
  if (licenseFlag !== null) {
    const match = LICENSE_CHOICES.find((c) => c.value === licenseFlag);
    if (!match) {
      p.cancel(
        `Unknown --license ${pc.red(licenseFlag || "(empty)")}. Options: ${LICENSE_CHOICES.map((c) => c.value).join(", ")}`,
      );
      process.exit(1);
    }
    license = match.value;
  } else if (!process.stdin.isTTY) {
    // A license has legal meaning, so the CLI will not pick one for the user,
    // and clack's prompt would never settle on a stdin already at EOF: Node
    // would drain the event loop and exit 0 with nothing submitted.
    failSubmit(
      `submit needs --license when there is no terminal. Run: ${pc.cyan("petdex submit <path> --license <id>")}. Options: ${LICENSE_CHOICES.map((c) => c.value).join(", ")}`,
    );
  } else {
    const picked = await p.select({
      message: "License for this pet's artwork (you keep the copyright)",
      options: LICENSE_CHOICES.map((c) => ({
        value: c.value,
        label: c.label,
      })),
    });
    if (p.isCancel(picked)) {
      p.cancel("Cancelled.");
      process.exit(1);
    }
    license = picked as LicenseChoice;
  }

  // Ensure auth before doing any work.
  const auth = await getAuth();
  // The account this batch is planned for, resolved **once**: the duplicate
  // lookup below and every upload must run as the same session, so the token and
  // the generation that pins it come from one read of one record. A `petdex
  // login` in another terminal would otherwise have the duplicates checked as one
  // account and the pets published as another.
  //
  // The batch resolves the session again after the prompts, and every one of
  // those checks the generation it gets back against this pin. A refresh keeps
  // the generation, so a batch that outlives its access token still finishes; a
  // login or a logout changes it, and the batch stops.
  let token: string;
  let pinnedGeneration: string;
  try {
    const pinned = await auth.getSessionTokenWithGeneration();
    if (!pinned) throw new Error("Not signed in.");
    token = pinned.accessToken;
    pinnedGeneration = pinned.generation;
  } catch (error) {
    p.cancel(authFailureMessage(error));
    process.exit(1);
  }
  let profileUrl = PETDEX_URL;
  try {
    profileUrl = userProfileUrl(await auth.whoami());
  } catch {
    /* non-fatal; submit can still continue */
  }

  const absPath = path.resolve(target);
  const stats = await stat(absPath).catch(() => null);
  if (!stats) {
    p.cancel(`No such file or directory: ${target}`);
    process.exit(1);
  }

  p.intro(pc.bgMagenta(pc.white(" petdex submit ")));
  const scan = p.spinner();
  scan.start(`Scanning ${absPath}`);
  const candidates = await collectCandidates(absPath, stats.isDirectory());
  scan.stop(
    candidates.length > 0
      ? `${candidates.length} pet${candidates.length === 1 ? "" : "s"} found`
      : pc.red("no pets found"),
  );

  if (candidates.length === 0) {
    p.cancel("A pet folder must contain pet.json and spritesheet.{webp,png}.");
    process.exit(1);
  }

  // Look up which of these are already owned by this user so we can skip
  // duplicates by default. Server-side check ignores `submittedBy` collisions
  // — we only flag pets the *same* signed-in user already submitted.
  const force = args.includes("--force");
  const ownedSlugs = force
    ? new Map<string, OwnedPet>()
    : await fetchOwnedSlugs(candidates, token);

  let toSubmit = candidates;
  let skipped = 0;
  if (ownedSlugs.size > 0) {
    const dupes = candidates.filter((c) =>
      ownedSlugs.has(deriveSlug(c.petIdHint)),
    );
    const fresh = candidates.filter(
      (c) => !ownedSlugs.has(deriveSlug(c.petIdHint)),
    );
    p.note(
      dupes
        .map((c) => {
          const owned = ownedSlugs.get(deriveSlug(c.petIdHint));
          const status = owned?.status ?? "unknown";
          return `${pc.yellow("•")} ${pc.bold(c.label)} ${pc.dim(`(${status})`)}`;
        })
        .join("\n"),
      `${dupes.length} already submitted by you`,
    );
    // The same rule as the license prompt: never let a prompt decide for a
    // caller that has no terminal. `--force` is the explicit way to say
    // "submit them again"; skipping is the default a terminal user would get.
    // Only a real duplicate needs that decision, not merely a non-empty map.
    if (dupes.length > 0 && !process.stdin.isTTY) {
      failSubmit(
        `${dupes.length} already submitted by you. No terminal to ask how to handle them. Re-run with ${pc.cyan("--force")} to submit them again, or remove them from this path first.`,
      );
    }
    const choice = await p.select({
      message: "How should we handle these duplicates?",
      options: [
        { value: "skip", label: "Skip duplicates (recommended)" },
        {
          value: "resubmit",
          label: "Submit all anyway (will create -2 / -3 slugs)",
        },
        { value: "cancel", label: "Cancel" },
      ],
      initialValue: "skip",
    });
    if (p.isCancel(choice) || choice === "cancel") {
      p.cancel("Aborted.");
      process.exit(1);
    }
    if (choice === "skip") {
      toSubmit = fresh;
      skipped = dupes.length;
      if (toSubmit.length === 0) {
        p.outro(
          `Nothing new to submit. Track approval at ${pc.underline(profileUrl)}.`,
        );
        return;
      }
    }
  }

  if (toSubmit.length > 1) {
    if (!process.stdin.isTTY) {
      failSubmit(
        `${toSubmit.length} pets to submit. No terminal to confirm the batch. Run this from a terminal, or submit one pet at a time: ${pc.cyan("petdex submit <path-to-one-pet>")}."`,
      );
    }
    const proceed = await p.confirm({
      message: `Submit ${pc.bold(String(toSubmit.length))} pet${toSubmit.length === 1 ? "" : "s"}?`,
    });
    if (p.isCancel(proceed) || !proceed) {
      p.cancel("Aborted.");
      process.exit(1);
    }
  }

  let succeeded = 0;
  let failed = 0;
  const failures: Array<{ label: string; error: string }> = [];

  // The token resolved before the prompts is the one the *interactive* part
  // used — the dedup lookup. A duplicate decision or a batch confirmation can
  // sit open for longer than an access token lives, and the presign below is
  // the first authenticated call made after all of them. So the batch
  // re-resolves here, once every prompt has settled: `getAccessToken()`
  // refreshes when the record is near expiry, and a dead session is reported
  // through `authFailureMessage` instead of as a 401 on the first pet.
  //
  // A batch longer than one token's life can still go stale mid-way, so a
  // presign that comes back 401 re-resolves and retries that pet once — the
  // server saying the bearer was refused is the only reliable trigger, and
  // it keeps a healthy batch at one resolve per token. When the refresh
  // cannot produce a token, *or* the store cannot produce a *different* one,
  // the whole batch stops with one report: repeating the same auth failure
  // per pet is the noise this loop exists to avoid, and the pets after it
  // would fail identically. A retry that is refused too is the server saying
  // the session itself is no good, which no later pet can fix.
  try {
    const resolved = await auth.getSessionTokenWithGeneration();
    if (!resolved) throw new SessionChangedError("signed out in another terminal");
    assertSameSession(resolved.generation, pinnedGeneration);
    token = resolved.accessToken;
  } catch (error) {
    // The prompts are the longest gap in the batch, and a login or a logout can
    // land in it. Stopping here means nothing is published as an account whose
    // duplicates were never checked.
    if (error instanceof SessionChangedError) {
      p.cancel(sessionSwitchMessage(error));
      process.exit(1);
    }
    p.cancel(authFailureMessage(error));
    process.exit(1);
  }

  let abortReason: string | null = null;
  /**
   * Refuse to touch the server as an account other than the pinned one.
   *
   * Re-read before every request the batch makes — the presign, each upload,
   * the registration — because a batch of any length gives another terminal time
   * to sign in or out, and a pet published after that point would be published
   * as somebody whose duplicates this batch never looked at.
   */
  const assertPinnedSession = async (): Promise<void> => {
    assertSameSession(await auth.getSessionGeneration(), pinnedGeneration);
  };
  // How many pets the loop actually entered. The tail after `break` is the
  // batch that was never sent; the pet the abort landed on is recorded as a
  // failure by the handler below like any other.
  let attempted = 0;
  for (const cand of toSubmit) {
    attempted++;
    const ps = p.spinner();
    ps.start(`Submitting ${pc.cyan(cand.label)}`);
    try {
      await assertPinnedSession();
      let result: SubmitOneResult;
      try {
        result = await submitOne(cand, token, license, assertPinnedSession);
      } catch (err) {
        if (!(err instanceof PresignAuthError)) throw err;
        let nextToken: string;
        try {
          const resolved = await auth.getSessionTokenWithGeneration();
          if (!resolved)
            throw new SessionChangedError("signed out in another terminal");
          // The refresh or retry answered for a different session: that is the
          // account switch this batch refuses to continue as, not a stale
          // bearer that a retry can fix.
          assertSameSession(resolved.generation, pinnedGeneration);
          nextToken = resolved.accessToken;
        } catch (authError) {
          if (authError instanceof SessionChangedError) throw authError;
          // This pet's presign went out and was refused; the store cannot
          // produce a token to retry with. Rethrown so the handler below
          // records the pet that was actually attempted, rather than folding
          // it into the pets that never were.
          abortReason = authFailureMessage(authError);
          throw authError;
        }
        // The store answered with the same bearer the server just refused:
        // the session exists but this token is not accepted, and sending it
        // again would only repeat the refusal. No later pet can fix that —
        // every one of them would spend a presign to learn the same thing —
        // so this stops the batch as well.
        if (nextToken === token) {
          abortReason = `the sign-in was refused and the stored session did not change (${err.message}); run ${pc.cyan("petdex login")} to sign in again`;
          throw err;
        }
        token = nextToken;
        try {
          result = await submitOne(cand, token, license, assertPinnedSession);
        } catch (retryError) {
          if (!(retryError instanceof PresignAuthError)) throw retryError;
          // A second 401 on a token this batch had just resolved: the session
          // is not usable, and every remaining pet would spend one presign to
          // learn the same thing. Stop here; this pet is recorded by the
          // handler below and the rest are reported as not attempted.
          abortReason = `the sign-in was rejected again after refreshing (${retryError.message}); run ${pc.cyan("petdex login")} to sign in again`;
          throw retryError;
        }
      }
      profileUrl = absoluteProfileUrl(result.profileUrl) ?? profileUrl;
      ps.stop(
        `${pc.green("✓")} ${pc.cyan(cand.label)} → ${formatSubmissionOutcome(result)}`,
      );
      succeeded++;
    } catch (err) {
      // When this pet's failure is what stopped the batch, the reason names
      // the cause once, here — the raw 401 would repeat what the reason
      // already says, and the pets that were never sent get no line of their
      // own to carry it when there are none of them.
      if (err instanceof SessionChangedError && abortReason === null)
        abortReason = sessionSwitchMessage(err);
      const msg = abortReason ?? (err as Error).message;
      ps.stop(
        `${pc.red("×")} ${pc.cyan(cand.label)} ${pc.red(msg.slice(0, 60))}`,
      );
      failures.push({ label: cand.label, error: msg });
      failed++;
    }
    // A retry the server refused on a freshly resolved token sets the reason
    // and rethrows so this handler records that pet; the remaining pets must
    // not be sent with the same rejected session.
    if (abortReason !== null) break;
  }

  if (abortReason !== null) {
    // Stopped mid-batch: only the pets after this point were never attempted,
    // and they are reported as one line naming the cause — "failed" would be
    // a claim the CLI cannot make about pets it never sent. The aborting pet
    // is already in the list above with its own cause, so a count of zero is
    // not a line at all: "0 not attempted" under a failure that explains
    // itself is noise, and in a script it reads as a failed item.
    const notAttempted = toSubmit.length - attempted;
    if (notAttempted > 0) {
      failures.push({
        label: `${notAttempted} not attempted`,
        error: abortReason,
      });
    }
  }

  if (failures.length > 0) {
    p.note(
      failures
        .map((f) => `${pc.red("•")} ${pc.bold(f.label)}: ${f.error}`)
        .join("\n"),
      "Failures",
    );
  }

  const skipPart = skipped > 0 ? `, ${pc.yellow(String(skipped))} skipped` : "";
  p.outro(
    [
      `${pc.green(String(succeeded))} submitted${skipPart}, ${
        failed > 0 ? pc.red(String(failed)) : pc.dim(String(failed))
      } failed.`,
      `Held submissions stay visible at ${pc.underline(profileUrl)}.`,
    ].join("\n"),
  );
  if (failed > 0) process.exit(1);
}

// ─── edit ──────────────────────────────────────────────────────────────────

async function cmdEdit(args: string[]): Promise<void> {
  const positionals = args.filter((a) => !a.startsWith("--"));
  const slug = positionals[0];
  if (!slug) {
    p.cancel(
      `Usage: ${pc.cyan('petdex edit <slug> [--desc "..."] [--displayName "..."] [--sprite ./new.webp] [--meta ./pet.json] [--zip ./pet.zip]')}`,
    );
    process.exit(1);
  }

  const auth = await getAuth();
  let token: string;
  try {
    const t = await auth.getAccessToken();
    if (!t) {
      p.cancel(`Not signed in. Run ${pc.cyan("petdex login")}.`);
      process.exit(1);
    }
    token = t;
  } catch (error) {
    p.cancel(authFailureMessage(error));
    process.exit(1);
  }

  function flagValue(flag: string): string | null {
    const idx = args.indexOf(flag);
    if (idx === -1) return null;
    const val = args[idx + 1];
    return typeof val === "string" && !val.startsWith("--") ? val : null;
  }

  const descArg = flagValue("--desc");
  const displayNameArg = flagValue("--displayName");
  const spritePath = flagValue("--sprite");
  const metaPath = flagValue("--meta");
  const zipPath = flagValue("--zip");

  if (!descArg && !displayNameArg && !spritePath && !metaPath && !zipPath) {
    p.cancel("Nothing to edit. Provide at least one flag.");
    process.exit(1);
  }

  p.intro(pc.bgMagenta(pc.white(" petdex edit ")));
  const s = p.spinner();
  s.start(`Resolving ${slug}`);

  const petRes = await fetch(`${PETDEX_URL}/api/pets/${slug}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!petRes.ok) {
    s.stop(pc.red("not found"));
    p.cancel(`Pet "${slug}" not found or you don't own it.`);
    process.exit(1);
  }
  const petData = (await petRes.json()) as { id?: string };
  const petId = petData.id;
  if (!petId) {
    s.stop(pc.red("could not resolve pet id"));
    process.exit(1);
  }
  s.stop(`Found ${pc.cyan(slug)}`);

  const body: Record<string, unknown> = {};
  if (descArg) body.description = descArg;
  if (displayNameArg) body.displayName = displayNameArg;

  if (spritePath || metaPath || zipPath) {
    s.start("Uploading assets");
    let spriteAsset: Awaited<ReturnType<typeof readEditSpriteAsset>> | null =
      null;
    let metaBuffer: Buffer | null = null;
    let zipBuffer: Buffer | null = null;
    try {
      spriteAsset = spritePath ? await readEditSpriteAsset(spritePath) : null;
      metaBuffer = metaPath ? await readEditMetadataAsset(metaPath) : null;
      zipBuffer = zipPath ? await readEditZipAsset(zipPath) : null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      s.stop(pc.red("asset validation failed"));
      p.cancel(message);
      process.exit(1);
    }
    const presignRes = await fetch(`${PETDEX_URL}/api/cli/edit-presign`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        petId,
        hasSprite: Boolean(spriteAsset),
        hasMeta: Boolean(metaBuffer),
        hasZip: Boolean(zipBuffer),
        spritesheetExt: spriteAsset?.format,
      }),
    });
    if (!presignRes.ok) {
      const text = await presignRes.text().catch(() => "");
      s.stop(pc.red(`asset presign failed: ${presignRes.status}`));
      p.cancel(text.slice(0, 120));
      process.exit(1);
    }

    const presigned = (await presignRes.json()) as {
      files?: Array<{
        role: "sprite" | "petjson" | "zip";
        uploadUrl: string;
        publicUrl: string;
      }>;
    };
    if (!Array.isArray(presigned.files)) {
      s.stop(pc.red("asset presign returned no files"));
      process.exit(1);
    }
    const slot = (role: "sprite" | "petjson" | "zip") => {
      const file = presigned.files?.find((f) => f.role === role);
      if (!file) {
        s.stop(pc.red(`asset presign missing ${role}`));
        process.exit(1);
      }
      return file;
    };

    if (spriteAsset) {
      const ss = slot("sprite");
      await putR2(ss.uploadUrl, spriteAsset.buffer, spriteAsset.contentType);
      const { width, height } = spriteAsset;
      body.spritesheetUrl = ss.publicUrl;
      body.spritesheetWidth = width;
      body.spritesheetHeight = height;
    }
    if (metaPath && metaBuffer) {
      const ms = slot("petjson");
      await putR2(ms.uploadUrl, metaBuffer, "application/json");
      body.petJsonUrl = ms.publicUrl;
      body.spriteVersionNumber = parseSpriteVersionNumber(
        JSON.parse(metaBuffer.toString("utf8")) as Record<string, unknown>,
      );
    }
    if (zipPath && zipBuffer) {
      const zs = slot("zip");
      await putR2(zs.uploadUrl, zipBuffer, "application/zip");
      body.zipUrl = zs.publicUrl;
    }
    s.stop("Assets uploaded");
  }

  s.start("Submitting edit");
  const editRes = await fetch(`${PETDEX_URL}/api/cli/edit`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Origin: PETDEX_URL,
    },
    body: JSON.stringify({ ...body, petId }),
  });

  if (!editRes.ok) {
    const text = await editRes.text().catch(() => "");
    s.stop(pc.red(`edit failed: ${editRes.status}`));
    p.cancel(text.slice(0, 120));
    process.exit(1);
  }

  const result = (await editRes.json()) as { status?: string };
  s.stop(
    result.status === "auto_approved"
      ? `${pc.green("✓")} Edit auto-approved and live`
      : `${pc.yellow("·")} Edit queued for admin review`,
  );

  emit("cli_edit_invoked", { cli_version: VERSION });
  p.outro(`Gallery: ${pc.underline(`${PETDEX_URL}/pets/${slug}`)}`);
}

// ─── candidate collection ──────────────────────────────────────────────────

type Candidate = {
  label: string;
  source: "folder" | "zip";
  petJson: string;
  petJsonObj: Record<string, unknown>;
  zipBuffer: Buffer;
  zipFileName: string;
  spritesheetBuffer: Buffer;
  spritesheetExt: "webp" | "png";
  petIdHint: string;
};

type SubmissionReviewOutcome = {
  decision: "approved" | "rejected" | "hold";
  applied: boolean;
  reasonCode: string | null;
  summary: string | null;
};

type SubmitOneResult = {
  slug: string;
  profileUrl?: string;
  review: SubmissionReviewOutcome;
};

async function collectCandidates(
  target: string,
  isDir: boolean,
): Promise<Candidate[]> {
  if (!isDir) {
    if (!target.endsWith(".zip")) {
      throw new Error(`Expected a .zip file or a folder, got: ${target}`);
    }
    const cand = await readZipCandidate(target);
    return cand ? [cand] : [];
  }

  const targetHasPetJson = await fileExists(path.join(target, "pet.json"));
  if (targetHasPetJson) {
    const cand = await readFolderCandidate(target);
    return cand ? [cand] : [];
  }

  const entries = await readdir(target, { withFileTypes: true });
  const out: Candidate[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const sub = path.join(target, e.name);
    const cand = await readFolderCandidate(sub);
    if (cand) out.push(cand);
  }
  return out;
}

async function readFolderCandidate(folder: string): Promise<Candidate | null> {
  const petJsonPath = path.join(folder, "pet.json");
  if (!(await fileExists(petJsonPath))) return null;

  let spritePath = path.join(folder, "spritesheet.webp");
  let spritesheetExt: "webp" | "png" = "webp";
  if (!(await fileExists(spritePath))) {
    const pngPath = path.join(folder, "spritesheet.png");
    if (!(await fileExists(pngPath))) return null;
    spritePath = pngPath;
    spritesheetExt = "png";
  }

  const petJson = await readFile(petJsonPath, "utf8");
  let petJsonObj: Record<string, unknown> = {};
  try {
    petJsonObj = JSON.parse(petJson);
  } catch {
    throw new Error(`pet.json in ${folder} is not valid JSON`);
  }
  const spritesheetBuffer = await readFile(spritePath);

  const zip = new JSZip();
  zip.file("pet.json", petJson);
  zip.file(`spritesheet.${spritesheetExt}`, spritesheetBuffer);
  const zipBuffer = Buffer.from(
    await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }),
  );

  const folderName = path.basename(folder);
  return {
    label: folderName,
    source: "folder",
    petJson,
    petJsonObj,
    zipBuffer,
    zipFileName: `${folderName}.zip`,
    spritesheetBuffer,
    spritesheetExt,
    petIdHint: typeof petJsonObj.id === "string" ? petJsonObj.id : folderName,
  };
}

async function readZipCandidate(zipPath: string): Promise<Candidate | null> {
  const buf = await readFile(zipPath);
  const zip = await JSZip.loadAsync(buf);
  const petJsonEntry = zip.file("pet.json");
  const webpEntry = zip.file("spritesheet.webp");
  const pngEntry = zip.file("spritesheet.png");
  const spriteEntry = webpEntry ?? pngEntry;
  const spritesheetExt: "webp" | "png" = webpEntry ? "webp" : "png";

  if (!petJsonEntry || !spriteEntry) {
    throw new Error(
      `Zip is missing pet.json or spritesheet.{webp,png}: ${zipPath}`,
    );
  }

  const petJson = await petJsonEntry.async("string");
  let petJsonObj: Record<string, unknown> = {};
  try {
    petJsonObj = JSON.parse(petJson);
  } catch {
    throw new Error(`pet.json in zip is not valid JSON`);
  }
  const spritesheetBuffer = Buffer.from(await spriteEntry.async("uint8array"));

  const baseName = path.basename(zipPath, ".zip");
  return {
    label: baseName,
    source: "zip",
    petJson,
    petJsonObj,
    zipBuffer: buf,
    zipFileName: path.basename(zipPath),
    spritesheetBuffer,
    spritesheetExt,
    petIdHint: typeof petJsonObj.id === "string" ? petJsonObj.id : baseName,
  };
}

// ─── upload pipeline ───────────────────────────────────────────────────────

/** A presign refusal that names the bearer as the problem (HTTP 401). */
class PresignAuthError extends Error {}

/**
 * The stored session stopped being the one a `submit` batch was planned for.
 *
 * Not an auth failure of the batch's own account: it is the CLI noticing that a
 * login or a logout in another terminal changed who the credentials belong to
 * while the batch was open. Nothing about the batch's token is wrong, so it is
 * reported as its own reason rather than as an expired sign-in.
 */
class SessionChangedError extends Error {}

/**
 * Refuse to continue a batch whose account changed, and say how it changed.
 *
 * Both facts are known here and neither is inferable later: `current === null`
 * is a sign-out, and anything else is a different session's generation.
 */
function assertSameSession(
  current: string | null,
  pinned: string,
): void {
  if (current === pinned) return;
  throw new SessionChangedError(
    current === null
      ? "signed out in another terminal"
      : "signed in as a different account in another terminal",
  );
}

function sessionSwitchMessage(error: SessionChangedError): string {
  return `The sign-in changed while this batch was open (${error.message}). Nothing else was sent, and the pets above were published as the account this batch checked. Run ${pc.cyan("petdex submit")} again to continue as the account that is signed in now.`;
}

/**
 * One pet's submission, refusing to continue if the signed-in account moved.
 *
 * `assertSession` runs before each request the submission makes — the presign,
 * the three uploads, the registration — because the account is what the whole
 * batch is pinned to: a pet uploaded after a login in another terminal would be
 * published as an account whose duplicates were never checked.
 */
async function submitOne(
  cand: Candidate,
  bearer: string,
  license: LicenseChoice,
  assertSession: () => Promise<void>,
): Promise<SubmitOneResult> {
  const { width, height } = parseImageDims(cand.spritesheetBuffer);
  if (width === 0 || height === 0) {
    throw new Error("spritesheet dimensions could not be parsed");
  }

  await assertSession();
  const presignRes = await fetch(`${PETDEX_URL}/api/cli/submit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      slugHint: deriveSlug(cand.petIdHint),
      petId: cand.petIdHint,
      spritesheetExt: cand.spritesheetExt,
    }),
  });

  if (presignRes.status === 401) {
    // The server refused the bearer itself, which is the one presign failure
    // a fresh token can fix. Typed separately so the batch can re-resolve and
    // retry instead of reporting the pet as failed.
    const text = await presignRes.text().catch(() => "");
    throw new PresignAuthError(`presign 401 ${text.slice(0, 100)}`);
  }
  if (!presignRes.ok) {
    const text = await presignRes.text().catch(() => "");
    throw new Error(`presign ${presignRes.status} ${text.slice(0, 100)}`);
  }

  const presigned = (await presignRes.json()) as {
    files: Array<{
      role: "zip" | "sprite" | "petjson";
      uploadUrl: string;
      publicUrl: string;
    }>;
  };

  const slot = (role: "zip" | "sprite" | "petjson") => {
    const f = presigned.files.find((x) => x.role === role);
    if (!f) throw new Error(`presign response missing ${role}`);
    return f;
  };
  const zipSlot = slot("zip");
  const spriteSlot = slot("sprite");
  const petSlot = slot("petjson");

  const spriteMime = cand.spritesheetExt === "png" ? "image/png" : "image/webp";

  // One check before the uploads (they are the writes that would plant files in
  // another account's submission) and one before the registration that names the
  // pet. The presign above already ran after a check.
  await assertSession();
  await Promise.all([
    putR2(zipSlot.uploadUrl, cand.zipBuffer, "application/zip"),
    putR2(spriteSlot.uploadUrl, cand.spritesheetBuffer, spriteMime),
    putR2(
      petSlot.uploadUrl,
      Buffer.from(cand.petJson, "utf8"),
      "application/json",
    ),
  ]);

  await assertSession();
  const reg = await fetch(`${PETDEX_URL}/api/cli/submit/register`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      zipUrl: zipSlot.publicUrl,
      spritesheetUrl: spriteSlot.publicUrl,
      petJsonUrl: petSlot.publicUrl,
      petId: cand.petIdHint,
      displayName: pickString(cand.petJsonObj.displayName, "Untitled pet"),
      description: pickString(
        cand.petJsonObj.description,
        "A Codex-compatible digital pet.",
      ),
      spritesheetWidth: width,
      spritesheetHeight: height,
      spriteVersionNumber: parseSpriteVersionNumber(cand.petJsonObj),
      license,
    }),
  });

  if (!reg.ok) {
    const text = await reg.text().catch(() => "");
    throw new Error(`register ${reg.status} ${text.slice(0, 100)}`);
  }

  const data = (await reg.json()) as SubmitOneResult;
  return data;
}

function formatSubmissionOutcome(result: SubmitOneResult): string {
  const slug = pc.dim(result.slug);
  const explanation = reviewExplanation(result.review);
  if (result.review.decision === "approved") {
    return `${slug} ${pc.green("approved")}`;
  }
  if (result.review.decision === "rejected") {
    return `${slug} ${pc.red("rejected")}${explanation ? pc.dim(`: ${explanation}`) : ""}`;
  }
  return `${slug} ${pc.yellow("held for review")}${explanation ? pc.dim(`: ${explanation}`) : ""}`;
}

function reviewExplanation(review: SubmissionReviewOutcome): string | null {
  const reasonCode = review.reasonCode ?? "";
  if (reasonCode.startsWith("duplicate_")) {
    return review.summary ?? "appears to duplicate an existing pet";
  }
  if (reasonCode.startsWith("policy_")) {
    return "possible policy issue";
  }
  if (reasonCode.startsWith("asset_")) {
    return "package file or spritesheet issue";
  }
  if (reasonCode === "review_timeout") return "automated review timed out";
  if (reasonCode === "review_error" || reasonCode === "review_failed") {
    return "automated review failed";
  }
  if (review.decision === "rejected")
    return "high-confidence automated review issue";
  if (review.decision === "hold")
    return "not confident enough to approve automatically";
  return null;
}

async function putR2(
  url: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  const res = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body,
  });
  if (!res.ok) {
    throw new Error(`R2 PUT ${res.status}`);
  }
}

// ─── helpers ───────────────────────────────────────────────────────────────

type OwnedPet = {
  slug: string;
  displayName: string;
  status: "pending" | "approved" | "rejected" | string;
  createdAt: string;
};

async function fetchOwnedSlugs(
  cands: Candidate[],
  bearer: string,
): Promise<Map<string, OwnedPet>> {
  const out = new Map<string, OwnedPet>();
  if (cands.length === 0) return out;
  try {
    const res = await fetch(`${PETDEX_URL}/api/cli/submit/check`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        candidates: cands.map((c) => ({
          petId: c.petIdHint,
          slugHint: deriveSlug(c.petIdHint),
        })),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return out; // older server: just skip dedup, don't block submit
    const data = (await res.json()) as { existing?: OwnedPet[] };
    for (const row of data.existing ?? []) {
      if (row && typeof row.slug === "string") out.set(row.slug, row);
    }
  } catch {
    /* server doesn't support dedup yet — fall back to old behavior */
  }
  return out;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function pickString(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  return fallback;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * ANSI escape sequences and the rest of C0/C1: the terminal gives these
 * bytes meaning, so a provider-supplied claim must not carry them to the
 * screen. ESC followed by `[` recolours or erases the line, an OSC sequence
 * can retitle or link the window, and even a bare carriage return can
 * overwrite what the reader just saw.
 */
const ANSI_SEQUENCE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these characters are what the rule is about; this matches them to strip them from display text.
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b[@-_]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: these characters are what the rule is about; this matches them to strip them from display text.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Remove terminal control characters from provider-supplied text.
 *
 * This is a display rule, deliberately not a credential-shape rule: the
 * stored bytes are never rejected or rewritten for containing controls, and
 * `parseStoredProfile` keeps answering the same thing for the same bytes.
 * Cleaning happens where a claim is about to be printed, so `whoami` and the
 * login messages cannot repaint the panel with an `email` or `sub` the
 * provider chose.
 */
function terminalSafe(value: string): string {
  return value.replace(ANSI_SEQUENCE, "").replace(CONTROL_CHARACTERS, "");
}

/** An `asString` value that is also safe to print, or null when nothing is. */
function displayString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = terminalSafe(value).trim();
  return text ? text : null;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    const str = asString(value);
    if (str) return str;
  }
  return null;
}

function petdexUrl(pathname: string): string {
  const base = PETDEX_URL.replace(/\/+$/, "");
  const pathPart = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${base}${pathPart}`;
}

function absoluteProfileUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.startsWith("http://") || value.startsWith("https://")) return value;
  return petdexUrl(value);
}

function userProfileUrl(
  user: {
    sub?: unknown;
    preferred_username?: unknown;
    username?: unknown;
  } | null,
): string {
  const handle =
    firstString(user?.preferred_username, user?.username) ??
    (typeof user?.sub === "string" ? user.sub.slice(-8).toLowerCase() : null);
  return handle
    ? petdexUrl(`/u/${encodeURIComponent(handle.toLowerCase())}`)
    : PETDEX_URL;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/** Mirrors deriveSlug in the web app's src/lib/slug.ts: a non-Latin pet id
 *  falls back to a deterministic pet-<hash> slug instead of "", so dedup
 *  and slugHint agree with what the server derives. Keep in sync. */
function deriveSlug(petId: string): string {
  const direct = slugify(petId);
  if (direct) return direct;
  const seed = petId.trim();
  if (!seed) return "";
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(seed)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `pet-${hash.toString(36).padStart(7, "0")}`;
}

// ─── telemetry ─────────────────────────────────────────────────────────────

function cmdTelemetry(args: string[]): void {
  const sub = args[0];
  if (sub === "on" || sub === "off") {
    // setEnabled returns false when ~/.petdex/telemetry.json can't be
    // written (read-only HOME, disk full, perms changed). Without
    // checking it we'd report "Telemetry disabled" while the live
    // config still reads enabled=true — the worst possible outcome
    // for a privacy toggle. Surface the failure and exit 1 so scripts
    // can detect it.
    const desired = sub === "on";
    if (setEnabled(desired)) {
      console.log(desired ? "Telemetry enabled" : "Telemetry disabled");
    } else {
      console.error(
        pc.red(
          `${pc.bold("Failed to persist preference.")} ~/.petdex/telemetry.json is not writable. Check filesystem permissions, then run \`petdex telemetry ${sub}\` again.`,
        ),
      );
      process.exit(1);
    }
  } else if (sub === "status" || !sub) {
    const status = getStatus();
    console.log(`Status: ${status.enabled ? "enabled" : "disabled"}`);
    if (status.install_id) console.log(`Install ID: ${status.install_id}`);
  } else {
    console.error(pc.red(`Unknown telemetry subcommand: ${sub}`));
    console.error("Use: petdex telemetry [on|off|status]");
    process.exit(1);
  }
}

// ─── run ───────────────────────────────────────────────────────────────────
// Last statement on purpose. main() dispatches synchronously up to a command's
// first await, so every const it reads has to be initialized by now. Calling
// it earlier left LICENSE_CHOICES in the temporal dead zone and broke `submit`.
main().catch((err) => {
  p.cancel(`petdex: ${(err as Error).message}`);
  process.exit(1);
});
