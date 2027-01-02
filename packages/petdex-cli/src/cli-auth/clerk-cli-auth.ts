import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import {
  accountLabel,
  type SavedSessionState,
  type SavedSessionSummary,
} from "./cli-messages.js";
import { startAuthServer } from "./lib/auth-server.js";
import { browserCommand } from "./lib/browser-command.js";
import { createCredentialStore } from "./lib/credential-store.js";
import {
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
} from "./lib/pkce.js";
import {
  exchangeCodeForTokens,
  fetchUserInfo,
  refreshAccessToken,
} from "./lib/token-exchange.js";
import type {
  ClerkCliAuthConfig,
  CredentialStore,
  LoginResult,
  TokenSet,
  UserInfo,
} from "./types.js";
import { ClerkCliAuthError } from "./types.js";

const DEFAULT_SCOPES = ["profile", "email", "openid", "offline_access"];

/**
 * The one record the session lives under.
 *
 * A session is a token pair *and* the profile it belongs to, and the two are
 * only ever meaningful together: a stored token with another account's name is
 * a session the CLI cannot report and cannot detect later, because the name
 * looks cached. Writing them as two keys meant a login was two writes, and every
 * reader had to re-read one key to check the other was still the one it started
 * with — a check that can lose the race it is checking for.
 *
 * They are therefore one value under one key, replaced by one `set`. Every write
 * that names the account — a login, a refresh that carries the profile forward,
 * a profile fetched after login — replaces the whole record, so a reader sees
 * one account's pair or the other's, never a mix.
 */
const SESSION_KEY = "petdex-session";

/**
 * The keys an earlier build split the session across.
 *
 * They are still *read* so an upgrade does not sign a user out: a `tokens` record
 * with no session record beside it is a legacy session, and the first write that
 * carries it forward (a refresh, a cached profile) moves it to `SESSION_KEY` in
 * one compare-and-swap. `logout` deletes them, and a successful login deletes
 * them best-effort — they hold a full access + refresh pair, and any older bundle
 * that still reads them would sign the machine back in as whoever wrote them.
 */
const LEGACY_TOKENS_KEY = "tokens";
const LEGACY_USER_KEY = "user";
const LEGACY_SESSION_KEY = "session";

/**
 * The shape of the value under `SESSION_KEY`.
 *
 * `generation` is a fresh identifier per login. A refresh carries it forward
 * untouched, so "the session a command started with" and "the session the store
 * holds now" are the same question as "did these two match", without going to
 * the network and without re-reading a second key. A caller that must not switch
 * accounts mid-flight (`submit`) pins it.
 */
interface StoredSession {
  v: 2;
  generation: string;
  tokens: TokenSet;
  user: UserInfo | null;
}

/**
 * A session as it was read, together with the bytes and key it came from.
 *
 * `storageKey` and `raw` are what every guarded write needs: the compare is on
 * the exact bytes this call acted on, and on the key those bytes live under — the
 * session key for the current layout, the legacy `tokens` key for a record an
 * older build wrote.
 */
interface SessionRecord {
  storageKey: string;
  raw: string;
  generation: string;
  tokens: TokenSet;
  user: UserInfo | null;
  /** The raw legacy `user` value, for a guarded write in the old layout. */
  legacyUserRaw?: string | null;
  /** Why the legacy profile could not be read, when it could not. */
  userReadFailure?: unknown;
}

type SessionLookup =
  | { kind: "none" }
  | { kind: "damaged"; key: string }
  | { kind: "ok"; record: SessionRecord };

/**
 * Parse the value under `SESSION_KEY`, or null when it is not a session.
 *
 * The token half is held to `readStoredTokens`' shape rule, so a record that
 * parses but names no credential is damaged rather than a signed-in account.
 * The profile is optional: a session whose userinfo call failed still has a
 * working credential, and `whoami` fetches the profile on demand.
 */
function parseSessionRecord(raw: string): {
  generation: string;
  tokens: TokenSet;
  user: UserInfo | null;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const record = parsed as Partial<StoredSession>;
  if (typeof record.generation !== "string" || !record.generation) return null;
  if (
    !record.tokens ||
    typeof record.tokens !== "object" ||
    Array.isArray(record.tokens)
  )
    return null;
  const tokens = readStoredTokens(JSON.stringify(record.tokens));
  if (!tokens.ok) return null;
  const user =
    record.user === null || record.user === undefined
      ? null
      : parseStoredProfile(JSON.stringify(record.user));
  return {
    generation: record.generation,
    tokens: tokens.tokens,
    user,
  };
}

/**
 * How many refreshes `getAccessToken()` will attempt before it settles for
 * whatever the store holds.
 *
 * One is the normal case. A second is only reached when the first refresh's
 * write-back was refused because another process replaced the session inside
 * the refresh window — and that replacement is itself a freshly written
 * session, so it almost always answers on the next read without any network
 * call at all. Reaching the cap means logins are landing faster than this
 * command can refresh, where another round would keep losing the same race.
 */
const MAX_REFRESH_ATTEMPTS = 2;

/**
 * How much life a token must have left to count as usable without a refresh.
 *
 * `resolveSession` refuses a token inside this window — it refreshes a record
 * that has a refresh token, and answers "not signed in" for one that does not.
 * `describeSavedSession` applies the same window so the summary can never call
 * a record usable while `getAccessToken()` refuses it: a token with ten
 * seconds left is not expired, but no command will act as it either, and the
 * login-failure copy has to say that instead of "still in use".
 */
const MIN_TOKEN_LIFETIME_MS = 30_000;

/**
 * The saved-session state for a token record, under the same availability
 * rule `resolveSession` applies: a record is `usable` when a command would
 * get a token from it, `expiring` when it has a little life left but no
 * refresh token to renew it, and `expired` once its expiry has passed. A
 * refresh token makes any expiry renew-able, so it is always `usable`.
 *
 * The three-way split exists because 'some seconds left' is neither expired
 * nor usable, and the old two-way rule picked the optimistic answer: it told
 * the reader a session was still in use while `getAccessToken()` answered
 * null.
 */
function savedSessionState(tokens: TokenSet, now: number): SavedSessionState {
  if (tokens.refreshToken) return "usable";
  // An absent expiry reads as "never expires" here, exactly as
  // `resolveSession` does with `?? Number.POSITIVE_INFINITY`.
  if (tokens.expiresAt === undefined) return "usable";
  if (tokens.expiresAt < now) return "expired";
  if (tokens.expiresAt < now + MIN_TOKEN_LIFETIME_MS) return "expiring";
  return "usable";
}

/**
 * How many times `whoami` re-reads the store to pair a profile with its
 * credential.
 *
 * One pass is the normal case. A second is only reached when a login landed
 * between the token read and the profile read (or answered the userinfo call
 * first), which is one writer moving once; the re-read almost always pairs.
 * Past the cap the call answers `null` rather than naming an account it
 * cannot tie to the credential it holds — a wrong name is worse than asking
 * the reader to run the command again.
 */
const WHOAMI_PROFILE_READS = 3;

/**
 * The one place that decides whether a stored `tokens` value is a credential.
 *
 * Three readers see the same bytes — `resolveSession` (through
 * `getStoredTokens`), `readCurrentSession` and `describeSavedSession` — and
 * all of them must give the same answer. Calling a `null`, `false`, `[]` or
 * `{}` record a token set sends `Bearer undefined` to the profile endpoint
 * and then reports "Signed in, but your profile couldn't be loaded", while
 * `describeSavedSession` calls the same bytes `damaged`. So the shape rule
 * lives here and the failure carries *why* it failed: bytes that are not JSON
 * at all are a parse error, bytes that parse into something else are a shape
 * error, and both become a `storage` answer upstream.
 *
 * The rule covers the optional fields too, not just `accessToken`, because the
 * readers used them differently and reached opposite verdicts on the same
 * bytes. `resolveSession` compares `expiresAt` with `>=` (a non-numeric string
 * fails that comparison, so the session is treated as stale) and folds `null`
 * into "never expires" with `??`; `describeSavedSession` compares the same
 * value with `<`, so a non-numeric string could be called `usable` while
 * `getAccessToken` answered `null`, and `null` was called `expired` while
 * `getAccessToken` handed the token back. A non-string `refreshToken` was
 * worse than a disagreement: when a refresh ran, it went into the request
 * body verbatim, so the provider was asked about a credential the CLI had
 * made up. `mapTokenResponse` only ever writes a `number` `expiresAt` and a
 * `string` `refreshToken`, so a record that fails these checks did not come
 * from this build (a hand-edit, an older layout, an external writer) —
 * declaring it not a token set is the honest answer, and the one every reader
 * can give without going to the network.
 *
 * `Array.isArray` here is defence in depth, the same way it is in
 * `parseStoredProfile`: a JSON array has no own `accessToken`, so the rule
 * below rejects it anyway and no behaviour test can tell the two apart
 * (deleting the guard leaves the gate green). It stays because it states, at
 * the point where the shape rule is written, what "an object" means; it is
 * not relied on by any test.
 */
type StoredTokensRead =
  | { ok: true; tokens: TokenSet }
  | { ok: false; reason: "parse"; error: unknown }
  | { ok: false; reason: "shape" };

function readStoredTokens(raw: string): StoredTokensRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, reason: "parse", error };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return { ok: false, reason: "shape" };
  const tokens = parsed as TokenSet;
  if (typeof tokens.accessToken !== "string" || !tokens.accessToken)
    return { ok: false, reason: "shape" };
  if (tokens.expiresAt !== undefined && typeof tokens.expiresAt !== "number")
    return { ok: false, reason: "shape" };
  if (
    tokens.refreshToken !== undefined &&
    typeof tokens.refreshToken !== "string"
  )
    return { ok: false, reason: "shape" };
  return { ok: true, tokens };
}

/**
 * The one place that decides whether a stored `user` value is a profile.
 *
 * Three readers see the same bytes — `whoami`, `getCachedUser` (the callback
 * page's label) and `describeSavedSession` — and all of them must give the
 * same answer; a split here is how `whoami` ends up trusting a cached value
 * that `describeSavedSession` refuses to name. So the rule lives here, the
 * same way `readStoredTokens` owns the `tokens` shape.
 *
 * The predicate is exactly `fetchUserInfo`'s, because that is the only
 * producer: a stored profile is whatever that call wrote back, so it has to
 * pass the check that call applies to the network answer — no more and no
 * less. Stricter is not safer here. Every extra field this function looked at
 * was a field the producer had not, so bytes the CLI itself wrote could fail
 * to read back: the slot never acted as a cache (each `whoami` paid a
 * userinfo round trip and rewrote the same bytes), and with the endpoint
 * unreachable the command reported a profile it held on disk as missing.
 *
 * `typeof x === "object"` is not enough on its own — `[]`, `{}`,
 * `{"error":"boom"}` and `{"sub":123}` are all objects, and handing one to
 * `whoami` prints it as the account or reports an identity with no subject.
 * So:
 *
 * - an object that is not null and not an array;
 * - `sub` present as a non-empty string — `fetchUserInfo` throws without it,
 *   and it is `accountLabel`'s last resort when there is no email.
 *
 * Nothing else is checked; in particular not `email`. `UserInfo` types it as
 * an optional string, but `fetchUserInfo` never inspects it, so an answer
 * carrying `"email": null` is written back as it stands and must read back as
 * a profile. `accountLabel` takes the first value whose `typeof` is
 * `"string"`, so a non-string `email` cannot reach a message — it falls
 * through to `username`, then `sub`.
 *
 * Extra keys (`username`, provider claims) are expected: `UserInfo` carries
 * an index signature, and a profile is not rejected for having them.
 *
 * `Array.isArray` is defence in depth, not a rule that carries behaviour: a
 * JSON array has no own `sub` property, so the check below rejects it anyway
 * and no test can tell the two apart. It stays because it states what this
 * function means by "an object" at the point where it says it, and costs
 * nothing; it is not relied on by any test.
 *
 * Damaged and falsey slots (`"null"`, `"false"`, `"0"`, `"\"\""`, an empty
 * string, bytes that are not JSON) also answer null: none of them names an
 * account, so the caller fetches the profile and writes it back. The raw
 * bytes stay with the caller as the write's expectation — see
 * `writeBackProfile`.
 */
function parseStoredProfile(raw: string | null): UserInfo | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const user = parsed as UserInfo;
  if (typeof user.sub !== "string" || user.sub.length === 0) return null;
  return user;
}

/**
 * Read the store's current `tokens` record and say which of three states it
 * is in, relative to the bytes a refresh was computed from.
 *
 * - `"same"`: the record is still those bytes. The failure is about the
 *   session the caller already had, so it is reported.
 * - `"changed"`: something replaced the record — a login, a winning refresh
 *   in another process. The caller's session is history; the new one answers
 *   the next pass.
 * - `"logged-out"`: the record is gone, and so is the session; `null` is the
 *   honest answer.
 * - `"unknown"`: the read failed. Reported like `"same"`: the caller is about
 *   to fail anyway, and a retry loop over an unreadable store would never
 *   end.
 *
 * At most `MAX_REFRESH_ATTEMPTS` reads, so a store that keeps changing under
 * a failing refresh cannot spin.
 */
type TokensVerdict = "same" | "changed" | "logged-out" | "unknown";

async function classifyTokens(
  raw: string | null,
  previous: string,
): Promise<TokensVerdict> {
  if (raw === null) return "logged-out";
  return raw === previous ? "same" : "changed";
}

/**
 * The token endpoint answered `invalid_grant` for a refresh.
 *
 * That is the provider saying *these* refresh credentials are dead — spent,
 * revoked, or expired — and `refreshAccessToken` reports it as
 * `token_exchange` because it shares the code with a failed code exchange.
 * For a reader the situation is different from a login that never was: the
 * store holds a session that cannot be renewed, and the fix is to sign in
 * again. The CLI's message table has a case for exactly that.
 */
function tokenExpired(error: unknown): ClerkCliAuthError {
  if (error instanceof ClerkCliAuthError && error.code === "token_expired")
    return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new ClerkCliAuthError(
    "token_expired",
    `Saved session could not be refreshed: ${detail}`,
  );
}

/**
 * Whether an `invalid_grant` answer is the only thing a failed refresh can
 * mean, rather than "the exchange failed for some reason".
 *
 * `refreshAccessToken` flattens every failure into `token_exchange`: a 400
 * with `error: invalid_grant`, a 503 from the endpoint, a DNS failure and an
 * aborted timeout all arrive as that one code. Only the first is evidence
 * the refresh credentials are dead; a 5xx or an offline machine says nothing
 * about them, and telling the reader to sign in again would be a wrong
 * answer with a destructive-sounding fix. Only the provider can draw that
 * line, so the body's `error` code — kept on the error by `token-exchange` —
 * is what decides, with the quoted description as a fallback for callers that
 * do not carry the code. Everything else keeps a temporary-failure reason.
 */
function isDeadRefreshGrant(error: unknown): boolean {
  if (!(error instanceof ClerkCliAuthError) || error.code !== "token_exchange")
    return false;
  // The provider's own code is the authoritative signal. Its description is
  // arbitrary text (`unknown refresh token`, `refresh token revoked`) and can
  // arrive *instead of* the code in the message, so the message alone misses
  // a genuine `invalid_grant` whenever a description is present.
  if (error.providerError === "invalid_grant") return true;
  const detail = (error.message ?? "").toLowerCase();
  return detail.includes("invalid_grant");
}

/**
 * A refresh that failed while the stored session was still the one it came
 * from. Dead credentials are `token_expired`; anything else — an endpoint
 * outage, an offline machine, a timeout — keeps its own code, because the
 * session may well still be valid and only the check failed.
 *
 * `readFailure` is the re-read that decides "still the same session" failing
 * too. The provider's answer still picks the code — the session's own fate
 * does not depend on whether this machine could read its copy — but the
 * message has to mention it: without that, a local credential file that
 * cannot be read looks exactly like a service outage, and the reader waits
 * for the endpoint instead of repairing the store.
 */
function refreshFailure(
  error: unknown,
  readFailure?: unknown,
): ClerkCliAuthError {
  const suffix =
    readFailure === undefined
      ? ""
      : `; the saved credentials also could not be read on this machine (${
          readFailure instanceof Error
            ? readFailure.message
            : String(readFailure)
        })`;
  if (isDeadRefreshGrant(error)) {
    const expired = tokenExpired(error);
    return suffix
      ? new ClerkCliAuthError(expired.code, `${expired.message}${suffix}`)
      : expired;
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new ClerkCliAuthError(
    "refresh_failed",
    `Saved session could not be checked with the sign-in service right now: ${detail}${suffix}`,
  );
}

function normalizeIssuer(issuer: string): string {
  const normalized = issuer.trim().replace(/\/+$/, "");
  try {
    const url = new URL(normalized);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("issuer must use http or https");
    }
    return normalized;
  } catch (error) {
    throw new ClerkCliAuthError(
      "config",
      `issuer must be a valid URL: ${(error as Error).message}`,
    );
  }
}

function storageError(operation: string, error: unknown): ClerkCliAuthError {
  if (error instanceof ClerkCliAuthError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new ClerkCliAuthError("storage", `Failed to ${operation}: ${detail}`);
}

async function openBrowserFallback(url: string): Promise<void> {
  console.log(`Open this URL to sign in:\n${url}`);

  const { command, args } = browserCommand(url);

  await new Promise<void>((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", () => resolve());
    child.unref();
    resolve();
  });
}

export class ClerkCliAuth {
  private readonly config: Required<
    Omit<ClerkCliAuthConfig, "openBrowser" | "storage">
  > & {
    storage: CredentialStore;
    openBrowser?: (url: string) => Promise<void>;
  };

  constructor(config: ClerkCliAuthConfig) {
    if (!config.clientId)
      throw new ClerkCliAuthError("config", "clientId is required");
    if (!config.issuer)
      throw new ClerkCliAuthError("config", "issuer is required");

    const environment = config.environment ?? "default";
    const storage =
      typeof config.storage === "object" && config.storage !== null
        ? config.storage
        : createCredentialStore(config.storage ?? "keychain", {
            environment,
            keychainService: config.keychainService,
          });

    this.config = {
      clientId: config.clientId,
      issuer: normalizeIssuer(config.issuer),
      scopes: config.scopes ?? DEFAULT_SCOPES,
      storage,
      keychainService: config.keychainService ?? "clerk-cli-auth",
      environment,
      callbackPort: config.callbackPort ?? 0,
      timeoutMs: config.timeoutMs ?? 120_000,
      openBrowser: config.openBrowser,
    };
  }

  async login(): Promise<LoginResult> {
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = await generateCodeChallenge(codeVerifier);
    const state = generateState();

    const server = await startAuthServer({
      expectedState: state,
      port: this.config.callbackPort,
      timeoutMs: this.config.timeoutMs,
    });

    try {
      const authorizeUrl = new URL(`${this.config.issuer}/oauth/authorize`);
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("client_id", this.config.clientId);
      authorizeUrl.searchParams.set("redirect_uri", server.redirectUri);
      authorizeUrl.searchParams.set("scope", this.config.scopes.join(" "));
      authorizeUrl.searchParams.set("state", state);
      authorizeUrl.searchParams.set("code_challenge", codeChallenge);
      authorizeUrl.searchParams.set("code_challenge_method", "S256");

      try {
        await (this.config.openBrowser ?? openBrowserFallback)(
          authorizeUrl.toString(),
        );
      } catch (error) {
        throw new ClerkCliAuthError(
          "config",
          `Failed to open authorization URL: ${(error as Error).message}`,
        );
      }

      const { code } = await server.waitForCallback();
      const tokens = await exchangeCodeForTokens({
        issuer: this.config.issuer,
        clientId: this.config.clientId,
        code,
        codeVerifier,
        redirectUri: server.redirectUri,
      });

      // Resolve the profile before touching storage, then commit the pair in
      // one write. `tokens` and `user` used to be two records written one after
      // the other, with the old profile deleted first to keep the window
      // narrow; two concurrent logins could still interleave and leave one
      // account's token beside the other's name. One record cannot be half
      // written, so the store holds A's session or B's, never a pair of each.
      const user = await fetchUserInfo({
        issuer: this.config.issuer,
        accessToken: tokens.accessToken,
      });
      await this.writeSession({ tokens, user });
      // A successful sign-in is the other safe moment to drop the legacy
      // records: the session record now describes the account, and an old
      // split copy beside it is a stale secret nothing should revive. Best
      // effort — unlike `logout`, the session is saved and a cleanup failure
      // must not turn a good login into a failed one.
      await this.clearLegacyRecords().catch(() => {});

      // Last, and only once every step that can still fail has succeeded.
      // The browser is holding its connection open until this call, so
      // answering earlier would report success for a login that then failed
      // to save its credentials — the same mismatch this deferral exists to
      // remove, just moved one step later.
      server.respond({ kind: "success" });
      return { tokens, user };
    } catch (error) {
      // Also reached when the opener rejects after the browser has already
      // delivered its callback, which is the case where only this call can
      // tell the reader anything. A no-op if the response was already sent.
      // A configuration failure is its own reason on the page: the reader's
      // fix is an updated or corrected CLI, not a retry of the code exchange
      // that never ran. What the failed sign-in left in place is passed along
      // too, read from the store and never the network — but only when the
      // store pairs a name with a credential-shaped record. An account the
      // CLI cannot act as (a profile with no `tokens` beside it, a record it
      // cannot parse) is not "still in use", and the page must not say it is.
      const reason = (error as { code?: unknown }).code;
      const previous = await this.describeSavedSession();
      // Account and state travel together or not at all: the page has no
      // default between them, and passing a name with no state would make it
      // describe a session it has no evidence for.
      const inEffect =
        (previous.state === "usable" ||
          previous.state === "expired" ||
          previous.state === "expiring") &&
        previous.label
          ? { previousAccount: previous.label, previousSession: previous.state }
          : {};
      server.respond({
        kind: "error",
        reason:
          reason === "userinfo" || reason === "storage"
            ? (`${reason}_failed` as const)
            : reason === "config"
              ? "config_failed"
              : "token_exchange_failed",
        ...inEffect,
      });
      throw error;
    } finally {
      server.close();
    }
  }

  /**
   * A token for the next API call, refreshed when it is about to expire.
   *
   * The refreshed record is written back only if the `tokens` record it was
   * computed from is still the one in the store (see `writeBackRefresh`).
   * The refresh holds a network round trip open, and a `petdex login`
   * finishing inside it used to have its session overwritten by a result
   * derived from the previous one — leaving the new account's profile beside
   * the old account's tokens, invisible to `whoami`, and destroying the new
   * session's refresh token. That is now refused instead.
   *
   * A refusal is not an error and prints nothing: the store's current
   * session is the newer one, so this call re-reads it and answers for *that*
   * account — the command carries on exactly as the next command would, just
   * without refreshing. `MAX_REFRESH_ATTEMPTS` bounds the loop; past it the
   * stored record is returned as it is rather than refreshing again, because
   * the server, not this 30-second heuristic, decides whether a token still
   * works.
   *
   * A *failed* refresh takes the same route through the store before it is
   * an error. The fetch can fail because `petdex login` replaced the session
   * inside the round trip — in which case the new session simply answers the
   * next pass, and there is nothing wrong with it — or because the issuer
   * refused *these* refresh credentials, or because the endpoint was briefly
   * unavailable. Only the middle case is a session the user has to renew; it
   * is the only one reported as `token_expired`, and only when the record is
   * still byte-for-byte the one the refresh was computed from. A temporary
   * failure keeps its own reason (`refresh_failed`) so the reader is not told
   * to sign in again over an outage.
   */
  async getAccessToken(): Promise<string | null> {
    return (await this.resolveSession())?.accessToken ?? null;
  }

  /**
   * The token and the exact session record it was read from.
   *
   * `whoami` needs the record, not only the token: the profile has to be the one
   * stored beside this credential, and the record's bytes are what a guarded
   * write-back names as its expectation.
   */
  private async resolveSession(): Promise<{
    accessToken: string;
    record: SessionRecord;
  } | null> {
    for (let attempt = 1; ; attempt++) {
      const record = await this.getStoredSession();
      if (!record) return null;

      const { tokens } = record;
      const expiresAt = tokens.expiresAt ?? Number.POSITIVE_INFINITY;
      if (expiresAt >= Date.now() + MIN_TOKEN_LIFETIME_MS)
        return { accessToken: tokens.accessToken, record };

      if (!tokens.refreshToken) return null;
      if (attempt > MAX_REFRESH_ATTEMPTS)
        return { accessToken: tokens.accessToken, record };

      let refreshed: TokenSet;
      try {
        refreshed = await refreshAccessToken({
          issuer: this.config.issuer,
          clientId: this.config.clientId,
          refreshToken: tokens.refreshToken,
          scopes: this.config.scopes,
        });
      } catch (error) {
        // Re-read before deciding. A login (or a winning refresh) that landed
        // inside this round trip owns the store now, and that session is what
        // the command must answer with — not "your session expired" about a
        // refresh token the store no longer describes. `storedTokensVerdict`
        // bounds the re-reads. "unknown" — the store could not be read at
        // all — is reported exactly like an unchanged record: there is no
        // evidence anyone replaced the session, and treating it as "a new
        // session landed" would re-run a refresh the provider just refused
        // until the attempt cap returns that same refused credential as if
        // it worked. The loop only continues on a record that actually
        // changed.
        const changed = await this.storedSessionVerdict(record.raw);
        if (changed.verdict === "logged-out") return null;
        if (changed.verdict === "same" || changed.verdict === "unknown")
          throw refreshFailure(error, changed.readFailure);
        continue;
      }
      const nextTokens = {
        ...tokens,
        ...refreshed,
        refreshToken: refreshed.refreshToken ?? tokens.refreshToken,
      };
      // Refused: the record changed while the refresh was in flight, so this
      // result belongs to a session the store no longer describes. Dropped,
      // not written — and not returned either, because the command must run
      // as the account that is actually signed in. The next pass reads that
      // account's record.
      const written = await this.writeBackRefresh(record, nextTokens);
      if (written) {
        // The record the guarded write committed, generation and profile
        // included: the write is the whole session, so this is exactly what
        // the store now holds.
        return {
          accessToken: nextTokens.accessToken,
          record: written,
        };
      }
    }
  }

  /**
   * Re-read the `tokens` record after a failed refresh, within a bound.
   *
   * The first read decides: unchanged bytes mean the failure is about the
   * session this call started with, and the second pass reads again. A record
   * that changed hands (or vanished) answers the first pass. The loop exists
   * for the opposite case: a login that is *still* writing can replace the
   * record again while this call is reading, so each observation is
   * classified in turn, up to `MAX_REFRESH_ATTEMPTS` reads.
   *
   * `readFailure` travels with an `unknown` verdict so the message built from
   * it can say the store could not be read, rather than leaving the reader to
   * guess "service outage" from a provider answer that was fine.
   */
  private async storedSessionVerdict(raw: string): Promise<{
    verdict: TokensVerdict;
    readFailure?: unknown;
  }> {
    // Every path out of this loop is a `return`, so the bound is the
    // `read + 1 >= MAX_REFRESH_ATTEMPTS` check rather than the loop header.
    // Keeping it that way leaves no unreachable tail for coverage to report
    // as a branch nobody exercises.
    for (let read = 0; ; read++) {
      let current: string | null;
      try {
        current = await this.currentSessionBytes();
      } catch (readFailure) {
        return { verdict: "unknown", readFailure };
      }
      const verdict = await classifyTokens(current, raw);
      if (verdict !== "changed") return { verdict };
      // Still moving: either this read is the settled one, or the next pass
      // in `getAccessToken` takes over on the last observation.
      if (read + 1 >= MAX_REFRESH_ATTEMPTS) return { verdict };
      await Promise.resolve();
    }
  }

  async whoami(): Promise<UserInfo | null> {
    // The credential comes first: the stored profile is evidence of a session
    // only because it travels in the same record as the tokens, so resolving the
    // session is what makes the profile below worth anything. A store that holds
    // a name with no credential is not "signed in", which is what reading the
    // profile first used to report.
    const session = await this.resolveSession();
    if (!session) return null;

    let current = session;
    for (let read = 0; read < WHOAMI_PROFILE_READS; read++) {
      if (current.record.userReadFailure)
        throw storageError("read user", current.record.userReadFailure);
      if (current.record.user) return current.record.user;

      // A session written by a login always carries the profile, so this is the
      // legacy case (or a login whose userinfo call failed): fetch it and store
      // it in the record it was fetched with.
      const user = await fetchUserInfo({
        issuer: this.config.issuer,
        accessToken: current.accessToken,
      });
      const written = await this.writeBackProfile(current.record, user);
      if (written) return user;
      // The record changed while userinfo was in flight: the answer names an
      // account the store no longer describes. Re-read and answer for the
      // session that is signed in now.
      const next = await this.readCurrentSession();
      if (!next) return null;
      current = { accessToken: next.tokens.accessToken, record: next };
    }
    return null;
  }

  /**
   * The store's current session, or null when it holds none.
   *
   * A plain read rather than `resolveSession`: the caller is mid-`whoami` and
   * only needs the record that replaced the one it held. A refresh here would be
   * a second network call in a re-read loop bounded by `WHOAMI_PROFILE_READS`;
   * the next command refreshes as usual.
   */
  private async readCurrentSession(): Promise<SessionRecord | null> {
    const lookup = await this.lookupSession();
    return lookup.kind === "ok" ? lookup.record : null;
  }

  /**
   * Write a profile fetched with a session's access token back into that same
   * record, and answer the new record when the write landed.
   *
   * One compare-and-swap on the whole record is the point: the profile can only
   * be stored beside the token pair it was fetched with, so a login that replaced
   * the record during the userinfo call makes the compare fail instead of
   * pairing the answer with the new account. A legacy session writes its profile
   * into the legacy key under the same condition.
   */
  private async writeBackProfile(
    record: SessionRecord,
    user: UserInfo,
  ): Promise<SessionRecord | null> {
    if (record.storageKey === SESSION_KEY) {
      const value = JSON.stringify({
        v: 2,
        generation: record.generation,
        tokens: record.tokens,
        user,
      });
      return (await this.replaceSession(record, value))
        ? { ...record, raw: value, user }
        : null;
    }

    let written: boolean;
    try {
      written = await this.config.storage.replaceIfUnchanged(
        LEGACY_USER_KEY,
        record.legacyUserRaw ?? null,
        JSON.stringify(user),
        // The condition: the `tokens` record must still be the bytes userinfo
        // ran with.
        { key: LEGACY_TOKENS_KEY, expected: record.raw },
      );
    } catch (error) {
      throw storageError("write user", error);
    }
    return written ? { ...record, user, legacyUserRaw: JSON.stringify(user) } : null;
  }

  /**
   * The stored profile, without any network call.
   *
   * It is deliberately *only* the profile: whether a credential is stored beside
   * it, and whether that credential could still work, are separate questions, and
   * `describeSavedSession` answers both together. Callers that must name an
   * account the CLI can still act as use that summary — a name is not a session.
   *
   * Never throws: a store it cannot read is reported as "no profile", which is
   * what the command's own credential access will hit anyway.
   */
  async getCachedUser(): Promise<UserInfo | null> {
    try {
      const lookup = await this.lookupSession();
      return lookup.kind === "ok" ? lookup.record.user : null;
    } catch {
      return null;
    }
  }

  /**
   * What a failed login left in the store, as far as reading it can say.
   *
   * Split from `getCachedUser` on purpose: the login-failure message used to
   * read "is there a cached name?" as "is there a session?", and both
   * directions of that are wrong. A usable token record with no `user` is a
   * state `login` itself can leave and every command still uses, and the
   * message called it "signed out". An expired token with no refresh token
   * sits beside a perfectly readable profile, and the message called that
   * account "still in use" while `getAccessToken()` returns null.
   *
   * The answer therefore carries two independent facts: whether the store
   * holds a credential-shaped `tokens` record (`state`), and which account
   * the pair names (`label`, when readable). The state uses
   * `savedSessionState`, the same availability rule `resolveSession` applies
   * — expiry, the refresh token, and the 30-second window — so "usable" here
   * means `getAccessToken()` would hand back a token, not merely that the
   * record parses. It still is not a live check — nothing here may go to the
   * network, and a revoked token reads the same — so the message built from
   * it says the attempt did not change the record, not that the session
   * works. A record with seconds left and no refresh token is `expiring`,
   * not `usable` and not `expired`: no command will act as it, and it has
   * not run out yet.
   *
   * A record that is present but does not parse is `damaged`, not `none`.
   * `none` means there was never anything to read; a damaged record is
   * evidence that something was saved and can no longer be read, and the
   * message for `none` ("nothing was saved before this attempt either")
   * would be a claim about the past the store contradicts.
   */
  async describeSavedSession(): Promise<SavedSessionSummary> {
    let lookup: SessionLookup;
    try {
      lookup = await this.lookupSession();
    } catch {
      return { state: "unknown" };
    }
    if (lookup.kind === "none") return { state: "none" };
    if (lookup.kind === "damaged") return { state: "damaged" };

    const { tokens, user } = lookup.record;
    return { state: savedSessionState(tokens, Date.now()), label: accountLabel(user) };
  }

  async logout(): Promise<void> {
    try {
      // The session record is what every read uses. The legacy keys are cleared
      // with it, deliberately not merged: the old `session` record in particular
      // holds a whole access + refresh pair, and a build that still understands
      // that layout would sign the machine back in as whoever wrote it.
      //
      // The legacy pair goes **first**. A refresh that started on those keys
      // migrates them by writing the session record under a guard that the
      // legacy token record is still the one it read; deleting it here first
      // makes that write fail instead of resurrecting the session after this
      // call signed out. The session record is then deleted last, so it cannot
      // be recreated behind this call either.
      //
      // Every delete is attempted, and any failure is reported: a secret left
      // behind is what this is meant to prevent.
      const legacy = await Promise.allSettled([
        this.config.storage.delete(LEGACY_SESSION_KEY),
        this.config.storage.delete(LEGACY_USER_KEY),
        this.config.storage.delete(LEGACY_TOKENS_KEY),
      ]);
      const failures = legacy.filter(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      try {
        await this.config.storage.delete(SESSION_KEY);
      } catch (error) {
        failures.push({ status: "rejected", reason: error });
      }
      if (failures.length > 0) throw failures[0].reason;
    } catch (error) {
      throw storageError("clear stored credentials", error);
    }
  }

  /**
   * The stored token pair and the session it belongs to.
   *
   * Public API, and the only reader whose caller is outside this package: an
   * embedder that needs the whole pair (refresh token, expiry, scope) rather than
   * the single access token `getAccessToken` hands out.
   *
   * The failure semantics match the rest of the class: only an absent record is
   * "no session", and answers `null`. A record that is present but is not a
   * session throws `storage`, exactly as `getAccessToken()` does on the same
   * bytes — answering `null` there would turn a damaged record back into "signed
   * out", which is the one thing this class must not say about a credential it
   * merely cannot read.
   */
  async getTokenSet(): Promise<TokenSet | null> {
    return (await this.getStoredSession())?.tokens ?? null;
  }

  /**
   * The generation of the session in the store right now, or null when there is
   * none.
   *
   * `submit` pins this before it looks up duplicates and checks it again before
   * every upload: a login or a logout in another terminal gives the store a new
   * generation (or none), and the batch stops instead of submitting as an account
   * whose duplicates it never checked. A refresh keeps the generation, which is
   * why a long batch can still refresh its way to the end.
   *
   * No network call and no refresh: this answers about the record, not about its
   * token.
   */
  async getSessionGeneration(): Promise<string | null> {
    const lookup = await this.lookupSession();
    return lookup.kind === "ok" ? lookup.record.generation : null;
  }

  /**
   * A usable token together with the generation of the record it came from, read
   * in **one** resolution.
   *
   * This is what `submit` pins. Asking for the token and the generation in two
   * calls would let a login land between them, which is the pairing the pin
   * exists to prevent: the batch would check duplicates as one account and
   * publish as another. Both values here come from the same read of the same
   * record, so they cannot disagree.
   *
   * No network call happens when the stored token is not near expiry; a refresh
   * keeps the generation, so a batch can still refresh its way to the end.
   */
  async getSessionTokenWithGeneration(): Promise<{
    accessToken: string;
    generation: string;
  } | null> {
    const session = await this.resolveSession();
    if (!session) return null;
    return {
      accessToken: session.accessToken,
      generation: session.record.generation,
    };
  }

  /**
   * Read the session record, or say why there is none.
   *
   * A present-but-unparseable record is `damaged` rather than absent: it is
   * evidence that something was saved and can no longer be read, and the callers
   * that build a message from it say so. A store that cannot be read at all
   * throws, which is a different failure from a value that is merely not a
   * session.
   */
  private async lookupSession(): Promise<SessionLookup> {
    let raw: string | null;
    try {
      raw = await this.config.storage.get(SESSION_KEY);
    } catch (error) {
      throw storageError("read the saved session", error);
    }

    if (raw !== null) {
      const parsed = parseSessionRecord(raw);
      if (!parsed) return { kind: "damaged", key: SESSION_KEY };
      return {
        kind: "ok",
        record: { ...parsed, storageKey: SESSION_KEY, raw },
      };
    }

    // No session record: a legacy split pair is still a session. It is read as
    // one, and the first write that carries it forward replaces it with a single
    // record.
    let tokensRaw: string | null;
    try {
      tokensRaw = await this.config.storage.get(LEGACY_TOKENS_KEY);
    } catch (error) {
      throw storageError("read tokens", error);
    }
    if (tokensRaw === null) return { kind: "none" };

    const read = readStoredTokens(tokensRaw);
    // A damaged record is reported with a fixed string, never the parser's own
    // message: those quote the bytes they choked on, and these bytes are the
    // session's secrets.
    if (!read.ok) return { kind: "damaged", key: LEGACY_TOKENS_KEY };

    let legacyUserRaw: string | null = null;
    let userReadFailure: unknown;
    try {
      legacyUserRaw = await this.config.storage.get(LEGACY_USER_KEY);
    } catch (error) {
      // The profile half of a legacy pair is optional for a summary (a token
      // record with no readable name is still a session), but a caller that
      // needs the name must hear about the failure rather than fetch it again.
      userReadFailure = error;
    }
    const user = parseStoredProfile(legacyUserRaw);
    return {
      kind: "ok",
      record: {
        storageKey: LEGACY_TOKENS_KEY,
        raw: tokensRaw,
        // A legacy record has no generation of its own. The subject is stable
        // across a refresh (only the tokens change), so a pinned batch keeps its
        // identity through one, and a login as another account does not.
        generation: `legacy:${user?.sub ?? "unknown"}`,
        tokens: read.tokens,
        user,
        legacyUserRaw,
        userReadFailure,
      },
    };
  }

  /**
   * The session record, throwing for a damaged one.
   *
   * The message is a fixed string. A parser's own message quotes the bytes that
   * failed to parse, and those bytes are a session's access and refresh tokens —
   * so the reason is stated once, in words that cannot carry them.
   */
  private async getStoredSession(): Promise<SessionRecord | null> {
    const lookup = await this.lookupSession();
    if (lookup.kind === "none") return null;
    if (lookup.kind === "damaged")
      throw storageError(
        lookup.key === LEGACY_TOKENS_KEY
          ? "parse stored tokens"
          : "parse the saved session",
        new Error(
          lookup.key === LEGACY_TOKENS_KEY
            ? "the saved token record is not a token set"
            : "the saved session record is not a session",
        ),
      );
    return lookup.record;
  }

  /**
   * The bytes a verdict about "did the session change" compares.
   *
   * The current layout's record is the session; a legacy pair's `tokens` value is
   * its identity, because that is what a refresh of it rewrites.
   */
  private async currentSessionBytes(): Promise<string | null> {
    try {
      const raw = await this.config.storage.get(SESSION_KEY);
      if (raw !== null) return raw;
      return await this.config.storage.get(LEGACY_TOKENS_KEY);
    } catch (error) {
      throw storageError("read the saved session", error);
    }
  }

  /** Commit a whole session in one write. */
  private async writeSession(session: {
    tokens: TokenSet;
    user: UserInfo | null;
  }): Promise<SessionRecord> {
    const record: StoredSession = {
      v: 2,
      generation: randomUUID(),
      tokens: session.tokens,
      user: session.user,
    };
    const raw = JSON.stringify(record);
    try {
      await this.config.storage.set(SESSION_KEY, raw);
    } catch (error) {
      throw storageError("write the session", error);
    }
    return {
      storageKey: SESSION_KEY,
      raw,
      generation: record.generation,
      tokens: record.tokens,
      user: record.user,
    };
  }

  /**
   * Replace the session record, but only onto the one that was read.
   *
   * The compare is byte-for-byte on the stored string rather than on the parsed
   * record: the store's unit is an opaque string, so bytes are the only comparison
   * that assumes nothing about JSON key order or number formatting, and a rewrite
   * carrying the same session in different bytes is refused too — one extra read,
   * never a wrong value.
   *
   * A legacy record is replaced by writing the session key only if it is still
   * absent: a login that landed in the meantime wrote it, and that session is the
   * newer one.
   */
  private async replaceSession(
    record: SessionRecord,
    value: string,
  ): Promise<boolean> {
    try {
      if (record.storageKey === SESSION_KEY)
        return await this.config.storage.replaceIfUnchanged(
          SESSION_KEY,
          record.raw,
          value,
        );
      // Migrating a legacy pair. The write is conditioned on the session key
      // still being absent *and* on the legacy token record this call read still
      // being there: a logout in between deleted it, and recreating the session
      // from bytes that no longer describe a signed-in user would sign them back
      // in. Both conditions are checked in the store's own section, so a logout
      // that lands before it makes this write fail, and one that lands after it
      // deletes the session this call just wrote.
      const written = await this.config.storage.replaceIfUnchanged(
        SESSION_KEY,
        null,
        value,
        { key: LEGACY_TOKENS_KEY, expected: record.raw },
      );
      if (written) await this.clearLegacyRecords().catch(() => {});
      return written;
    } catch (error) {
      throw storageError("write the session", error);
    }
  }

  /** Best-effort removal of the split records an earlier build wrote. */
  private async clearLegacyRecords(): Promise<void> {
    await Promise.all([
      this.config.storage.delete(LEGACY_TOKENS_KEY),
      this.config.storage.delete(LEGACY_USER_KEY),
      this.config.storage.delete(LEGACY_SESSION_KEY),
    ]);
  }

  /**
   * Write a refreshed token pair back onto the session it was computed from.
   *
   * Answers the new record when the write landed, or null when the stored record
   * changed while the refresh was in flight — another `petdex login`, a logout,
   * or another process's refresh. The caller then keeps that record and drops
   * this result: writing it would pair the newer account's profile with the older
   * account's tokens and destroy the newer session's refresh token.
   *
   * The generation and the profile travel with the new tokens in the same write,
   * so a refresh can never produce a half-updated session.
   */
  private async writeBackRefresh(
    record: SessionRecord,
    tokens: TokenSet,
  ): Promise<SessionRecord | null> {
    const value = JSON.stringify({
      v: 2,
      generation: record.generation,
      tokens,
      user: record.user,
    } satisfies StoredSession);
    if (!(await this.replaceSession(record, value))) return null;
    return {
      storageKey: SESSION_KEY,
      raw: value,
      generation: record.generation,
      tokens,
      user: record.user,
    };
  }
}
