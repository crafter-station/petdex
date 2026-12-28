import type { MetadataRoute } from "next";

import { asc, isNotNull } from "drizzle-orm";

import { CODING_AGENTS } from "@/lib/coding-agents";
import { getCollectionSitemapEntries } from "@/lib/collections";
import { db, schema } from "@/lib/db/client";
import {
  buildAbsoluteLocaleAlternates,
  buildAbsoluteUrl,
} from "@/lib/locale-routing";
import { IS_MOCK } from "@/lib/mock";
import { getPetSitemapEntries } from "@/lib/pets";
import { PET_KINDS, PET_VIBES } from "@/lib/types";

export const revalidate = 86400;

type EntryInput = {
  pathname: string;
  lastModified: Date;
  changeFrequency: NonNullable<
    MetadataRoute.Sitemap[number]["changeFrequency"]
  >;
  priority: number;
};

function expandLocalizedEntry(entry: EntryInput): MetadataRoute.Sitemap {
  return [
    {
      url: buildAbsoluteUrl(entry.pathname, "en"),
      lastModified: entry.lastModified,
      changeFrequency: entry.changeFrequency,
      priority: entry.priority,
      alternates: buildAbsoluteLocaleAlternates(entry.pathname),
    },
    {
      url: buildAbsoluteUrl(entry.pathname, "es"),
      lastModified: entry.lastModified,
      changeFrequency: entry.changeFrequency,
      priority: entry.priority,
      alternates: buildAbsoluteLocaleAlternates(entry.pathname),
    },
    {
      url: buildAbsoluteUrl(entry.pathname, "zh"),
      lastModified: entry.lastModified,
      changeFrequency: entry.changeFrequency,
      priority: entry.priority,
      alternates: buildAbsoluteLocaleAlternates(entry.pathname),
    },
  ];
}

type CreatorSitemapEntry = {
  handle: string;
  updatedAt: Date;
};

async function getCreatorSitemapEntries(): Promise<CreatorSitemapEntry[]> {
  if (IS_MOCK || !process.env.DATABASE_URL) return [];
  try {
    const rows = await db
      .select({
        handle: schema.userProfiles.handle,
        updatedAt: schema.userProfiles.updatedAt,
      })
      .from(schema.userProfiles)
      .where(isNotNull(schema.userProfiles.handle))
      .orderBy(asc(schema.userProfiles.handle));

    const seen = new Set<string>();
    const entries: CreatorSitemapEntry[] = [];
    for (const row of rows) {
      const normalized = row.handle?.trim().toLowerCase();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      entries.push({
        handle: normalized,
        updatedAt: row.updatedAt,
      });
    }
    return entries;
  } catch {
    return [];
  }
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [pets, collections, creators] = await Promise.all([
    getPetSitemapEntries(),
    getCollectionSitemapEntries(),
    getCreatorSitemapEntries(),
  ]);
  const now = new Date();

  const staticEntries: EntryInput[] = [
    {
      pathname: "/",
      lastModified: now,
      changeFrequency: "daily",
      priority: 1,
    },
    {
      pathname: "/download",
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.9,
    },
    {
      pathname: "/about",
      lastModified: now,
      changeFrequency: "monthly",
      priority: 0.8,
    },
    {
      pathname: "/built-with",
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.8,
    },
    {
      pathname: "/community",
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.7,
    },
    {
      pathname: "/docs",
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.7,
    },
    {
      pathname: "/chibi",
      lastModified: now,
      changeFrequency: "monthly",
      priority: 0.5,
    },
    {
      pathname: "/brand",
      lastModified: now,
      changeFrequency: "monthly",
      priority: 0.5,
    },
    {
      pathname: "/brand/logo-system",
      lastModified: now,
      changeFrequency: "monthly",
      priority: 0.5,
    },
    {
      pathname: "/brand/brand-assets",
      lastModified: now,
      changeFrequency: "monthly",
      priority: 0.5,
    },
    {
      pathname: "/leaderboard",
      lastModified: now,
      changeFrequency: "daily",
      priority: 0.7,
    },
    {
      pathname: "/collections",
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.7,
    },
    {
      pathname: "/requests",
      lastModified: now,
      changeFrequency: "daily",
      priority: 0.6,
    },
    {
      pathname: "/legal/takedown",
      lastModified: now,
      changeFrequency: "yearly",
      priority: 0.2,
    },
  ];

  const vibeEntries: EntryInput[] = PET_VIBES.map((vibe) => ({
    pathname: `/vibe/${vibe}`,
    lastModified: now,
    changeFrequency: "weekly",
    priority: 0.7,
  }));

  const kindEntries: EntryInput[] = PET_KINDS.map((kind) => ({
    pathname: `/kind/${kind}`,
    lastModified: now,
    changeFrequency: "weekly",
    priority: 0.7,
  }));

  const petEntries: EntryInput[] = pets.map((pet) => ({
    pathname: `/pets/${pet.slug}`,
    lastModified: pet.importedAt ? new Date(pet.importedAt) : now,
    changeFrequency: "weekly",
    priority: pet.featured ? 0.9 : 0.6,
  }));

  const collectionEntries: EntryInput[] = collections.map((collection) => ({
    pathname: `/collections/${collection.slug}`,
    lastModified: collection.updatedAt ?? now,
    changeFrequency: "weekly",
    priority: collection.featured ? 0.8 : 0.5,
  }));

  const agentEntries: EntryInput[] = CODING_AGENTS.map((agent) => ({
    pathname: `/agents/${agent.slug}`,
    lastModified: now,
    changeFrequency: "weekly",
    priority: 0.8,
  }));

  const creatorEntries: EntryInput[] = creators.map((creator) => ({
    pathname: `/u/${creator.handle}`,
    lastModified: creator.updatedAt ?? now,
    changeFrequency: "weekly",
    priority: 0.6,
  }));

  return [
    ...staticEntries,
    ...agentEntries,
    ...vibeEntries,
    ...kindEntries,
    ...petEntries,
    ...collectionEntries,
    ...creatorEntries,
  ].flatMap(expandLocalizedEntry);
}
