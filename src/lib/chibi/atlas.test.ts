import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import sharp from "sharp";

import {
  chibiPetJson,
  integerScaleForMascot,
  posesForState,
} from "@/lib/chibi/atlas";
import { CHIBI_MASCOTS, CHIBI_PUBLIC_DIR } from "@/lib/chibi/catalog";
import { mascotCellSize, mascotGrid } from "@/lib/chibi/muelle-art";
import { petStates } from "@/lib/pet-states";
import {
  canonicalSpriteDimensions,
  detectSpriteAtlas,
} from "@/lib/sprite-atlas";

const publicRoot = path.join(process.cwd(), "public", CHIBI_PUBLIC_DIR);

describe("chibi atlas generation", () => {
  it("keeps Muelle pose reuse aligned with every Petdex state frame count", () => {
    for (const state of petStates) {
      expect(posesForState(state.id)).toHaveLength(state.frames);
    }
  });

  it("picks a nearest-neighbour integer scale that fits a 192x208 cell", () => {
    for (const mascot of CHIBI_MASCOTS) {
      const { columns, rows } = mascotCellSize(mascot.id);
      const scale = integerScaleForMascot(mascot.id);
      expect(scale).toBeGreaterThanOrEqual(1);
      expect(columns * scale).toBeLessThanOrEqual(192);
      expect(rows * scale).toBeLessThanOrEqual(208);
    }
  });

  it("renders crab grids at the Muelle cell size", () => {
    const grid = mascotGrid("crab", "neutral", false);
    expect(grid).toHaveLength(15);
    expect(grid[0]).toHaveLength(22);
  });

  it("pairs the Muelle crab with claude-crab", () => {
    const crab = CHIBI_MASCOTS.find((mascot) => mascot.id === "crab");
    expect(crab).toBeDefined();
    if (!crab) return;
    expect(crab.chibiOf).toBe("claude-crab");
    expect(chibiPetJson(crab).chibiOf).toBe("claude-crab");
  });

  it("credits Muelle as the source in every generated pet.json", () => {
    for (const mascot of CHIBI_MASCOTS) {
      const json = chibiPetJson(mascot);
      expect(json.source).toMatchObject({
        label: "Source: Muelle",
        project: "Muelle",
        url: "https://github.com/crafter-station/Muelle",
        homepage: "https://muelle.crafter.run",
      });
    }
  });

  it("commits v1 Petdex atlas dimensions for every mascot", async () => {
    const expected = canonicalSpriteDimensions(1);
    for (const mascot of CHIBI_MASCOTS) {
      const file = path.join(publicRoot, mascot.id, "spritesheet.png");
      const { width, height } = await sharp(readFileSync(file)).metadata();
      expect(width).toBe(expected.width);
      expect(height).toBe(expected.height);
      expect(detectSpriteAtlas(width ?? 0, height ?? 0)).toMatchObject({
        version: 1,
        rows: 9,
        scale: 1,
      });
    }
  });
});
