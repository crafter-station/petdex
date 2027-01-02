"use client";

import { useEffect, useRef, useState } from "react";

import { useUser } from "@clerk/nextjs";
import { ArrowUpRight } from "lucide-react";
import { useTranslations } from "next-intl";

import {
  type CrafterLaunchesLocale,
  type CrafterLaunchesOutcome,
  LAUNCHES_DISMISS_KEY,
  launchesPageUrl,
  pickLaunchesEmail,
  subscribeToCrafterLaunches,
} from "@/lib/crafter-launches";
import { cn } from "@/lib/utils";

import {
  CrafterLaunchesCard,
  type CrafterLaunchesChrome,
  useLaunchesLocale,
} from "@/components/brand/crafter-launches-cta";

type CrafterLaunchesCtaAuthProps = {
  source: string;
  className?: string;
};

// Only ever imported client-side (dynamic import after auth intent), so the
// dismissal flag can seed state directly without a flash of the wrong CTA.
function readDismissed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(LAUNCHES_DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

// Only reachable once Clerk is mounted: CrafterLaunchesCta dynamically
// imports this file after useAuthIntent() reports authActive, because
// useUser() throws in the anonymous shell.
export function CrafterLaunchesCtaAuth({
  source,
  className,
}: CrafterLaunchesCtaAuthProps) {
  const t = useTranslations("crafterLaunches");
  const locale = useLaunchesLocale();
  const { isLoaded, user } = useUser();
  const [dismissed, setDismissed] = useState(readDismissed);

  if (dismissed) return null;

  const email = isLoaded ? pickLaunchesEmail(user) : null;
  const chrome: CrafterLaunchesChrome = {
    className,
    eyebrow: t("eyebrow"),
    title: t("title"),
    body: t("body"),
    consent: t("consent"),
    dismissLabel: t("dismiss"),
    onDismiss: () => {
      setDismissed(true);
      try {
        window.localStorage.setItem(LAUNCHES_DISMISS_KEY, "1");
      } catch {}
    },
  };

  if (!isLoaded) {
    return (
      <CrafterLaunchesCard
        {...chrome}
        action={
          <button
            type="button"
            disabled
            className="toy-btn toy-btn-cobalt h-10 rounded-full px-4 text-xs opacity-60"
          >
            {t("submitting")}
          </button>
        }
      />
    );
  }

  if (!email) {
    return (
      <CrafterLaunchesCard
        {...chrome}
        action={fallbackLink(locale, source, t("openPage"))}
      />
    );
  }

  // Keyed by account + address: signing in as someone else (or a different
  // verified address) remounts this subtree, which drops any in-flight or
  // finished request instead of carrying it across accounts.
  return (
    <CrafterLaunchesRequest
      key={`${user?.id ?? "unknown"}:${email}`}
      chrome={chrome}
      email={email}
      locale={locale}
      source={source}
    />
  );
}

type CrafterLaunchesRequestProps = {
  chrome: CrafterLaunchesChrome;
  email: string;
  locale: CrafterLaunchesLocale;
  source: string;
};

// Request state lives only in memory and only for this account + address.
function CrafterLaunchesRequest({
  chrome,
  email,
  locale,
  source,
}: CrafterLaunchesRequestProps) {
  const t = useTranslations("crafterLaunches");
  const [outcome, setOutcome] = useState<CrafterLaunchesOutcome | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const active = useRef(true);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const settled = outcome === "queued" || outcome === "deferred";
  const failed =
    outcome === "invalid" ||
    outcome === "rate_limited" ||
    outcome === "unavailable";
  const disabled = submitting || settled;

  const handleSubscribe = async () => {
    if (submitting || settled) return;
    setSubmitting(true);
    const result = await subscribeToCrafterLaunches({
      email,
      locale,
      ref: source,
    });
    // A late answer from a previous account/address must not land here.
    if (!active.current) return;
    setSubmitting(false);
    setOutcome(result);
  };

  const label = () => {
    if (submitting) return t("submitting");
    if (outcome === "queued") return t("requestReceived");
    if (outcome === "deferred") return t("requestSaved");
    return t("subscribeAs", { email });
  };

  const status = () => {
    if (outcome === "queued") return t("queued");
    if (outcome === "deferred") return t("deferred");
    if (outcome === "rate_limited") return t("rateLimited");
    if (outcome === "unavailable" || outcome === "invalid") {
      return t("unavailable");
    }
    return undefined;
  };

  return (
    <CrafterLaunchesCard
      {...chrome}
      status={status()}
      action={
        <>
          <button
            type="button"
            onClick={() => void handleSubscribe()}
            disabled={disabled}
            className={cn(
              "toy-btn toy-btn-cobalt h-10 max-w-[280px] rounded-full px-4 text-xs",
              disabled && "cursor-not-allowed opacity-60",
            )}
          >
            <span className="truncate">{label()}</span>
          </button>
          {settled || failed
            ? fallbackLink(locale, source, t("openPage"))
            : null}
        </>
      }
    />
  );
}

function fallbackLink(
  locale: CrafterLaunchesLocale,
  source: string,
  label: string,
) {
  return (
    <a
      href={launchesPageUrl(locale, source)}
      target="_blank"
      rel="noreferrer"
      className="toy-btn toy-btn-pearl h-10 rounded-full px-4 text-xs text-brand"
    >
      {label}
      <ArrowUpRight className="size-3.5" />
    </a>
  );
}
