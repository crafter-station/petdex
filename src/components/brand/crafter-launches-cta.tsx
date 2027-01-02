"use client";

import { useEffect, useState } from "react";

import { ArrowUpRight } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";

import {
  type CrafterLaunchesLocale,
  LAUNCHES_DISMISS_KEY,
  launchesPageUrl,
} from "@/lib/crafter-launches";
import { cn } from "@/lib/utils";

import { useAuthIntent } from "@/components/auth/auth-intent";

import { hasLocale } from "@/i18n/config";

type CrafterLaunchesCtaProps = {
  source: string;
  className?: string;
};

type AuthCtaComponent = React.ComponentType<CrafterLaunchesCtaProps>;

export function CrafterLaunchesCta({
  source,
  className,
}: CrafterLaunchesCtaProps) {
  const { authActive } = useAuthIntent();
  const t = useTranslations("crafterLaunches");
  const locale = useLaunchesLocale();
  // null = not read yet, so the card never flashes for someone who
  // dismissed it (same contract as CrafterLaunchpadStrip).
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  const [AuthCta, setAuthCta] = useState<AuthCtaComponent | null>(null);

  useEffect(() => {
    try {
      setDismissed(window.localStorage.getItem(LAUNCHES_DISMISS_KEY) === "1");
    } catch {
      setDismissed(false);
    }
  }, []);

  // Clerk mounts lazily (ConditionalAuthProviders), so the one-click button
  // only exists once the user showed auth intent. Until the chunk lands the
  // anonymous card stays on screen to keep the slot height stable, and a
  // failed chunk fetch leaves that card in place instead of breaking the page.
  useEffect(() => {
    if (!authActive || AuthCta) return;
    let cancelled = false;
    void import("@/components/brand/crafter-launches-cta-auth")
      .then((mod) => {
        if (!cancelled) setAuthCta(() => mod.CrafterLaunchesCtaAuth);
      })
      .catch(() => {
        // Stale deploy or offline: the anonymous link card is the fallback.
      });
    return () => {
      cancelled = true;
    };
  }, [AuthCta, authActive]);

  if (dismissed !== false) return null;

  if (authActive && AuthCta)
    return <AuthCta source={source} className={className} />;

  return (
    <CrafterLaunchesCard
      className={className}
      eyebrow={t("eyebrow")}
      title={t("title")}
      body={t("body")}
      consent={t("consent")}
      dismissLabel={t("dismiss")}
      onDismiss={() => {
        setDismissed(true);
        try {
          window.localStorage.setItem(LAUNCHES_DISMISS_KEY, "1");
        } catch {}
      }}
      action={
        <a
          href={launchesPageUrl(locale, source)}
          target="_blank"
          rel="noreferrer"
          className="toy-btn toy-btn-pearl h-10 rounded-full px-4 text-xs text-brand"
        >
          {t("openPage")}
          <ArrowUpRight className="size-3.5" />
        </a>
      }
    />
  );
}

type CrafterLaunchesCardProps = {
  eyebrow: string;
  title: string;
  body: string;
  consent: string;
  dismissLabel: string;
  action: React.ReactNode;
  status?: string;
  className?: string;
  onDismiss: () => void;
};

// Text/chrome shared by every card state, so the loading, anonymous, and
// one-click variants cannot drift apart.
export type CrafterLaunchesChrome = Pick<
  CrafterLaunchesCardProps,
  | "eyebrow"
  | "title"
  | "body"
  | "consent"
  | "dismissLabel"
  | "className"
  | "onDismiss"
>;

// Shared presentational shell. Lives in the Clerk-free module so both the
// anonymous card and the lazy auth variant render identical chrome.
export function CrafterLaunchesCard({
  eyebrow,
  title,
  body,
  consent,
  dismissLabel,
  action,
  status,
  className,
  onDismiss,
}: CrafterLaunchesCardProps) {
  return (
    <aside
      aria-label={title}
      className={cn(
        "toy-shell relative flex flex-col gap-4 rounded-3xl px-5 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6",
        className,
      )}
    >
      <div className="min-w-0">
        <span className="toy-tag toy-tag-volt inline-block rounded-full px-2.5 py-0.5">
          {eyebrow}
        </span>
        <h2 className="mt-2.5 text-lg font-semibold tracking-[-0.025em] text-foreground">
          {title}
        </h2>
        <p className="mt-1.5 max-w-xl text-sm leading-6 text-muted-1">{body}</p>
      </div>

      <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
        <div className="flex flex-wrap items-center gap-2">
          {action}
          <button
            type="button"
            onClick={onDismiss}
            aria-label={dismissLabel}
            className="inline-flex size-8 items-center justify-center rounded-full text-base leading-none text-muted-2 transition hover:bg-surface hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          >
            <span aria-hidden="true">&times;</span>
          </button>
        </div>
        {/* Always mounted so assistive tech announces the request result
            when it lands; empty until there is something to say. */}
        <p
          role="status"
          aria-live="polite"
          className="max-w-[280px] text-[11px] leading-4 text-muted-2"
        >
          {status ?? ""}
        </p>
        <p className="max-w-[300px] text-[11px] leading-4 text-muted-3">
          {consent}
        </p>
      </div>
    </aside>
  );
}

export function useLaunchesLocale(): CrafterLaunchesLocale {
  const locale = useLocale();
  return hasLocale(locale) ? locale : "en";
}
