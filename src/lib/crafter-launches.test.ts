import { describe, expect, it } from "bun:test";

import * as launchesModule from "@/lib/crafter-launches";
import {
  CRAFTER_LAUNCHES_CONSENT,
  CRAFTER_LAUNCHES_ORIGIN,
  LAUNCHES_DISMISS_KEY,
  launchesPageUrl,
  pickLaunchesEmail,
  subscribeToCrafterLaunches,
} from "@/lib/crafter-launches";

import en from "@/i18n/messages/en.json";
import es from "@/i18n/messages/es.json";
import zh from "@/i18n/messages/zh.json";

const verified = (emailAddress: string) => ({
  emailAddress,
  verification: { status: "verified" },
});
const unverified = (emailAddress: string) => ({
  emailAddress,
  verification: { status: "unverified" },
});

describe("pickLaunchesEmail", () => {
  it("falls back to a verified secondary when the primary is unverified", () => {
    expect(
      pickLaunchesEmail({
        primaryEmailAddress: unverified("Primary@Example.com"),
        emailAddresses: [
          unverified("primary@example.com"),
          verified("Second@Example.com"),
        ],
      }),
    ).toBe("second@example.com");
  });

  it("rejects the GitHub noreply address", () => {
    expect(
      pickLaunchesEmail({
        primaryEmailAddress: verified("12345+railly@users.noreply.github.com"),
        emailAddresses: [verified("12345+railly@users.noreply.github.com")],
      }),
    ).toBeNull();
  });

  it("normalizes case and surrounding whitespace", () => {
    expect(
      pickLaunchesEmail({
        primaryEmailAddress: verified("  Railly.Hugo@Example.COM  "),
      }),
    ).toBe("railly.hugo@example.com");
  });

  it("treats a missing verification block as ineligible", () => {
    expect(
      pickLaunchesEmail({
        // Petdex's mock Clerk user has no verification field at all.
        primaryEmailAddress: { emailAddress: "mock@petdex.dev" },
        emailAddresses: [{ emailAddress: "mock@petdex.dev" }],
      }),
    ).toBeNull();
  });

  it("returns null without a user", () => {
    expect(pickLaunchesEmail(null)).toBeNull();
    expect(pickLaunchesEmail(undefined)).toBeNull();
  });

  it("rejects malformed and overlong addresses", () => {
    expect(
      pickLaunchesEmail({ primaryEmailAddress: verified("not-an-email") }),
    ).toBeNull();
    expect(
      pickLaunchesEmail({
        primaryEmailAddress: verified(`${"a".repeat(250)}@example.com`),
      }),
    ).toBeNull();
  });

  it("accepts 254 characters and rejects 255", () => {
    const domain = "@example.com";
    const at254 = `${"a".repeat(254 - domain.length)}${domain}`;
    const at255 = `${"a".repeat(255 - domain.length)}${domain}`;

    expect(at254).toHaveLength(254);
    expect(at255).toHaveLength(255);
    expect(pickLaunchesEmail({ primaryEmailAddress: verified(at254) })).toBe(
      at254,
    );
    expect(
      pickLaunchesEmail({ primaryEmailAddress: verified(at255) }),
    ).toBeNull();
  });
});

describe("launchesPageUrl", () => {
  it("carries only the source ref, never an address", () => {
    const url = new URL(launchesPageUrl("es", "petdex-home"));
    expect(url.origin).toBe(CRAFTER_LAUNCHES_ORIGIN);
    expect(url.pathname).toBe("/es/launches");
    expect([...url.searchParams.keys()]).toEqual(["ref"]);
    expect(url.searchParams.get("ref")).toBe("petdex-home");
    expect(url.href).not.toContain("@");
  });

  it("encodes refs that need escaping", () => {
    const url = launchesPageUrl("zh", "petdex built with");
    expect(url).toContain("ref=petdex%20built%20with");
    expect(url).toContain("/zh/launches");
  });

  it("round-trips any ref through URLSearchParams", () => {
    const ref = "petdex built-with&x=1+a@b";
    const url = new URL(launchesPageUrl("en", ref));

    expect(url.searchParams.get("ref")).toBe(ref);
    expect([...url.searchParams.keys()]).toEqual(["ref"]);
    expect(url.search).not.toContain("@");
    expect(url.hash).toBe("");
  });
});

describe("subscribeToCrafterLaunches", () => {
  it("posts to the launches endpoint with no credentials", async () => {
    const { calls, fetchImpl } = recordingFetch(202, {
      status: "accepted",
      delivery: "queued",
    });

    await subscribeToCrafterLaunches(
      { email: "user@example.com", locale: "en", ref: "petdex-home" },
      fetchImpl,
    );

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe(`${CRAFTER_LAUNCHES_ORIGIN}/api/launches/subscribe`);
    expect(call.init.method).toBe("POST");
    expect(call.init.mode).toBe("cors");
    expect(call.init.credentials).toBe("omit");
    expect(call.init.cache).toBe("no-store");
    expect(call.init.redirect).toBe("error");
    expect(call.init.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(String(call.init.body))).toEqual({
      email: "user@example.com",
      locale: "en",
      ref: "petdex-home",
    });
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("maps 202 queued and deferred", async () => {
    expect(
      await subscribeToCrafterLaunches(
        { email: "user@example.com", locale: "en", ref: "petdex-home" },
        recordingFetch(202, { status: "accepted", delivery: "queued" })
          .fetchImpl,
      ),
    ).toBe("queued");

    expect(
      await subscribeToCrafterLaunches(
        { email: "user@example.com", locale: "en", ref: "petdex-home" },
        recordingFetch(202, { status: "accepted", delivery: "deferred" })
          .fetchImpl,
      ),
    ).toBe("deferred");
  });

  it("maps 202 with an unexpected body to unavailable", async () => {
    for (const body of [{}, { status: "accepted" }, { status: "other" }]) {
      expect(
        await subscribeToCrafterLaunches(
          { email: "user@example.com", locale: "en", ref: "petdex-home" },
          recordingFetch(202, body).fetchImpl,
        ),
      ).toBe("unavailable");
    }
  });

  it("maps 400 to invalid", async () => {
    expect(
      await subscribeToCrafterLaunches(
        { email: "nope", locale: "en", ref: "petdex-home" },
        recordingFetch(400, { status: "invalid" }).fetchImpl,
      ),
    ).toBe("invalid");
  });

  it("maps 429 to rate_limited", async () => {
    expect(
      await subscribeToCrafterLaunches(
        { email: "user@example.com", locale: "en", ref: "petdex-home" },
        recordingFetch(429, { status: "rate_limited" }).fetchImpl,
      ),
    ).toBe("rate_limited");
  });

  it("maps 403, 503, and network failures to unavailable", async () => {
    for (const status of [403, 503, 500]) {
      expect(
        await subscribeToCrafterLaunches(
          { email: "user@example.com", locale: "en", ref: "petdex-home" },
          recordingFetch(status, { status: "error" }).fetchImpl,
        ),
      ).toBe("unavailable");
    }

    const failing = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;

    expect(
      await subscribeToCrafterLaunches(
        { email: "user@example.com", locale: "en", ref: "petdex-home" },
        failing,
      ),
    ).toBe("unavailable");
  });

  it("fails closed when the endpoint redirects", async () => {
    // `redirect: "error"` surfaces a redirect as a rejected fetch.
    const redirected = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;

    expect(
      await subscribeToCrafterLaunches(
        { email: "user@example.com", locale: "en", ref: "petdex-home" },
        redirected,
      ),
    ).toBe("unavailable");
  });

  it("maps a body that is not JSON to unavailable", async () => {
    const html = (async () =>
      new Response("<html>oops</html>", {
        status: 202,
      })) as unknown as typeof fetch;

    expect(
      await subscribeToCrafterLaunches(
        { email: "user@example.com", locale: "en", ref: "petdex-home" },
        html,
      ),
    ).toBe("unavailable");
  });
});

describe("crafter launches constants", () => {
  it("keeps the dismissal key and no browser-wide signup gate", () => {
    expect(LAUNCHES_DISMISS_KEY).toBe("petdex:crafter-launches:dismissed");
    // A shared "requested" flag would disable 1-click for a second Clerk
    // account in the same browser, so it must not come back.
    expect("LAUNCHES_DONE_KEY" in launchesModule).toBe(false);
  });

  it("exposes a bare origin the CSP can allowlist", () => {
    expect(CRAFTER_LAUNCHES_ORIGIN).toBe("https://crafter.run");
    expect(CRAFTER_LAUNCHES_ORIGIN).not.toContain("*");
  });

  it("keeps consent copy verbatim in every locale file", () => {
    expect(en.crafterLaunches.consent).toBe(CRAFTER_LAUNCHES_CONSENT.en);
    expect(es.crafterLaunches.consent).toBe(CRAFTER_LAUNCHES_CONSENT.es);
    expect(zh.crafterLaunches.consent).toBe(CRAFTER_LAUNCHES_CONSENT.zh);
  });
});

type FetchCall = {
  url: string;
  init: RequestInit & { signal?: AbortSignal };
};

function recordingFetch(
  status: number,
  body: unknown,
): {
  calls: FetchCall[];
  fetchImpl: typeof fetch;
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
