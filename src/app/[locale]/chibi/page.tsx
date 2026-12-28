import Link from "next/link";

import { getTranslations } from "next-intl/server";

import {
  CHIBI_MASCOTS,
  chibiSpritesheetPath,
  MUELLE_AUTHOR,
  MUELLE_LICENSE,
  MUELLE_REPO_URL,
} from "@/lib/chibi/catalog";
import { buildLocaleAlternates, withLocale } from "@/lib/locale-routing";

import { ChibiShowcase } from "@/components/chibi/chibi-showcase";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";

import { hasLocale } from "@/i18n/config";

export const dynamic = "force-static";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const t = await getTranslations({
    locale: hasLocale(locale) ? locale : "en",
    namespace: "chibi.metadata",
  });

  return {
    title: t("title"),
    description: t("description"),
    alternates: buildLocaleAlternates(
      "/chibi",
      hasLocale(locale) ? locale : undefined,
    ),
    openGraph: {
      title: t("ogTitle"),
      description: t("description"),
      images: ["/og.png"],
    },
  };
}

export default async function ChibiPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const localeValue = hasLocale(locale) ? locale : "en";
  const t = await getTranslations("chibi");

  const pets = CHIBI_MASCOTS.map((mascot) => ({
    id: mascot.id,
    displayName: mascot.displayName,
    description: mascot.description,
    spritesheetSrc: chibiSpritesheetPath(mascot.id),
    chibiOfLabel: mascot.chibiOf
      ? t("chibiOf", { slug: mascot.chibiOf })
      : null,
    chibiOfHref: mascot.chibiOf
      ? withLocale(`/pets/${mascot.chibiOf}`, localeValue)
      : null,
    pairingNote: mascot.chibiOf
      ? t("pairingNote", { name: mascot.displayName, slug: mascot.chibiOf })
      : null,
  }));

  return (
    <main className="min-h-dvh bg-background text-foreground">
      <SiteHeader />
      <section className="petdex-hero relative -mt-14 overflow-clip pt-14">
        <div className="relative mx-auto flex w-full max-w-6xl flex-col gap-10 px-5 pb-16 md:px-8">
          <header className="mt-6 max-w-3xl">
            <p className="toy-tag inline-block rounded-full bg-toy-volt px-2.5 py-1 text-[#101944] shadow-[0_2px_0_#C9A91F]">
              {t("eyebrow")}
            </p>
            <h1 className="mt-4 font-heading text-5xl leading-tight font-semibold tracking-tight md:text-6xl">
              {t("title")}
            </h1>
            <p className="mt-5 max-w-2xl text-lg leading-8 text-muted-2">
              {t("body")}
            </p>
            <p className="mt-4 text-sm leading-6 text-muted-2">
              {t.rich("credit", {
                author: MUELLE_AUTHOR,
                license: MUELLE_LICENSE,
                project: (chunks) => (
                  <Link
                    href={MUELLE_REPO_URL}
                    className="font-medium text-foreground underline-offset-2 hover:underline"
                    rel="noreferrer"
                    target="_blank"
                  >
                    {chunks}
                  </Link>
                ),
              })}
            </p>
            <p className="mt-2 text-sm text-muted-3">{t("atlasHint")}</p>
          </header>

          <ChibiShowcase pets={pets} selectAria={t("selectAria")} />
        </div>
      </section>
      <SiteFooter />
    </main>
  );
}
