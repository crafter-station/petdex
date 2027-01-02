// Opt-in bridge from Petdex into Crafter Station's weekly launch list.
// Deliberately alias-free so `next.config.ts` can import the origin for CSP.
export const CRAFTER_LAUNCHES_ORIGIN = "https://crafter.run";

export const LAUNCHES_DISMISS_KEY = "petdex:crafter-launches:dismissed";

export const CRAFTER_LAUNCHES_CONSENT = {
  en: "By subscribing, you agree to receive one email a week from Crafter Station about upcoming launches. You can unsubscribe anytime.",
  es: "Al suscribirte, aceptas recibir un correo por semana de Crafter Station sobre próximos lanzamientos. Puedes darte de baja cuando quieras.",
  zh: "订阅即表示你同意每周接收一封来自 Crafter Station 的英文邮件，内容为即将推出的发布。你可以随时退订。",
} as const;

export type CrafterLaunchesLocale = keyof typeof CRAFTER_LAUNCHES_CONSENT;

export type CrafterLaunchesOutcome =
  | "queued"
  | "deferred"
  | "invalid"
  | "rate_limited"
  | "unavailable";

const SUBSCRIBE_PATH = "/api/launches/subscribe";
const SUBSCRIBE_TIMEOUT_MS = 15_000;
const MAX_EMAIL_LENGTH = 254;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const GITHUB_NOREPLY = /@users\.noreply\.github\.com$/i;

type LaunchEmailCandidate = {
  emailAddress?: string | null;
  verification?: { status?: string | null } | null;
};

type LaunchEmailUser = {
  primaryEmailAddress?: LaunchEmailCandidate | null;
  emailAddresses?: readonly LaunchEmailCandidate[] | null;
} | null;

function eligibleEmail(
  candidate: LaunchEmailCandidate | null | undefined,
): string | null {
  if (!candidate) return null;
  // Only verified addresses are eligible. Clerk marks mock/test users and
  // unconfirmed sign-ups without a verification status, so they fail here.
  if (candidate.verification?.status !== "verified") return null;
  const raw =
    typeof candidate.emailAddress === "string" ? candidate.emailAddress : "";
  const email = raw.trim().toLowerCase();
  if (!email || email.length > MAX_EMAIL_LENGTH) return null;
  if (GITHUB_NOREPLY.test(email)) return null;
  if (!EMAIL_SHAPE.test(email)) return null;
  return email;
}

// Returns the first verified, routable address on the Clerk user, or null
// when we must stay on the anonymous link fallback.
export function pickLaunchesEmail(user: LaunchEmailUser): string | null {
  if (!user) return null;
  const candidates = [user.primaryEmailAddress, ...(user.emailAddresses ?? [])];
  for (const candidate of candidates) {
    const email = eligibleEmail(candidate);
    if (email) return email;
  }
  return null;
}

// Public launches page URL. Carries only the source ref, never an address.
export function launchesPageUrl(
  locale: CrafterLaunchesLocale,
  ref: string,
): string {
  return `${CRAFTER_LAUNCHES_ORIGIN}/${locale}/launches?ref=${encodeURIComponent(ref)}`;
}

type SubscribeInput = {
  email: string;
  locale: CrafterLaunchesLocale;
  ref: string;
};

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const body = await response.json();
    return typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function subscribeToCrafterLaunches(
  { email, locale, ref }: SubscribeInput,
  fetchImpl: typeof fetch = fetch,
): Promise<CrafterLaunchesOutcome> {
  let response: Response;
  try {
    response = await fetchImpl(`${CRAFTER_LAUNCHES_ORIGIN}${SUBSCRIBE_PATH}`, {
      method: "POST",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      // A redirect here means the endpoint moved somewhere we did not
      // allowlist; fail closed to the launches page instead of following it.
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, locale, ref }),
      signal: AbortSignal.timeout(SUBSCRIBE_TIMEOUT_MS),
    });
  } catch {
    return "unavailable";
  }

  if (response.status === 400) return "invalid";
  if (response.status === 429) return "rate_limited";
  if (response.status !== 202) return "unavailable";

  const body = await readJson(response);
  if (body.status !== "accepted") return "unavailable";
  if (body.delivery === "queued") return "queued";
  if (body.delivery === "deferred") return "deferred";
  return "unavailable";
}
