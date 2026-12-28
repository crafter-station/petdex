import type { ChibiMascot } from "@/lib/chibi/catalog";
import {
  MUELLE_AUTHOR,
  MUELLE_LICENSE,
  MUELLE_REPO_URL,
  MUELLE_SITE_URL,
} from "@/lib/chibi/catalog";
import {
  type MuelleFace,
  mascotCellSize,
  mascotGrid,
  paintGrid,
} from "@/lib/chibi/muelle-art";
import { type PetStateId, petStates } from "@/lib/pet-states";
import {
  SPRITE_COLUMNS,
  SPRITE_FRAME_HEIGHT,
  SPRITE_FRAME_WIDTH,
} from "@/lib/sprite-atlas";

export type AtlasPose = {
  face: MuelleFace;
  step: boolean;
  flip: boolean;
};

/**
 * Closest Muelle poses for each Petdex state. Missing locomotion and
 * reactions reuse walk (step), blink (sleep), sad, happy, and love.
 */
export function posesForState(state: PetStateId): AtlasPose[] {
  const stand = (face: MuelleFace, count: number): AtlasPose[] =>
    Array.from({ length: count }, () => ({
      face,
      step: false,
      flip: false,
    }));
  const walk = (face: MuelleFace, frames: number, flip: boolean): AtlasPose[] =>
    Array.from({ length: frames }, (_, index) => ({
      face,
      step: index % 2 === 1,
      flip,
    }));

  switch (state) {
    case "idle":
      return [
        { face: "neutral", step: false, flip: false },
        { face: "neutral", step: false, flip: false },
        { face: "neutral", step: false, flip: false },
        { face: "sleep", step: false, flip: false },
        { face: "neutral", step: false, flip: false },
        { face: "neutral", step: false, flip: false },
      ];
    case "running-right":
      return walk("neutral", 8, false);
    case "running-left":
      return walk("neutral", 8, true);
    case "waving":
      return walk("happy", 4, false);
    case "jumping":
      return [
        { face: "neutral", step: false, flip: false },
        { face: "happy", step: false, flip: false },
        { face: "happy", step: true, flip: false },
        { face: "happy", step: false, flip: false },
        { face: "neutral", step: false, flip: false },
      ];
    case "failed":
      return walk("sad", 8, false);
    case "waiting":
      return stand("sleep", 6);
    case "running":
      return walk("neutral", 6, false);
    case "review":
      return [
        { face: "neutral", step: false, flip: false },
        { face: "neutral", step: false, flip: false },
        { face: "love", step: false, flip: false },
        { face: "love", step: false, flip: false },
        { face: "neutral", step: false, flip: false },
        { face: "neutral", step: false, flip: false },
      ];
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function flipRgba(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(rgba.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const src = (y * width + x) * 4;
      const dst = (y * width + (width - 1 - x)) * 4;
      out[dst] = rgba[src];
      out[dst + 1] = rgba[src + 1];
      out[dst + 2] = rgba[src + 2];
      out[dst + 3] = rgba[src + 3];
    }
  }
  return out;
}

function blit(
  dest: Uint8Array,
  destWidth: number,
  source: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  originX: number,
  originY: number,
) {
  for (let y = 0; y < sourceHeight; y += 1) {
    const destY = originY + y;
    if (destY < 0) continue;
    for (let x = 0; x < sourceWidth; x += 1) {
      const destX = originX + x;
      if (destX < 0) continue;
      const src = (y * sourceWidth + x) * 4;
      if (source[src + 3] === 0) continue;
      const dst = (destY * destWidth + destX) * 4;
      dest[dst] = source[src];
      dest[dst + 1] = source[src + 1];
      dest[dst + 2] = source[src + 2];
      dest[dst + 3] = source[src + 3];
    }
  }
}

export function integerScaleForMascot(id: ChibiMascot["id"]): number {
  const { columns, rows } = mascotCellSize(id);
  return Math.max(
    1,
    Math.min(
      Math.floor(SPRITE_FRAME_WIDTH / columns),
      Math.floor(SPRITE_FRAME_HEIGHT / rows),
    ),
  );
}

export function renderFrame(
  id: ChibiMascot["id"],
  pose: AtlasPose,
): Uint8Array {
  const scale = integerScaleForMascot(id);
  const painted = paintGrid(mascotGrid(id, pose.face, pose.step), scale);
  const rgba = pose.flip
    ? flipRgba(painted.rgba, painted.width, painted.height)
    : painted.rgba;
  const frame = new Uint8Array(SPRITE_FRAME_WIDTH * SPRITE_FRAME_HEIGHT * 4);
  const originX = Math.floor((SPRITE_FRAME_WIDTH - painted.width) / 2);
  const originY = SPRITE_FRAME_HEIGHT - painted.height;
  blit(
    frame,
    SPRITE_FRAME_WIDTH,
    rgba,
    painted.width,
    painted.height,
    originX,
    originY,
  );
  return frame;
}

export function composeChibiAtlas(id: ChibiMascot["id"]): {
  width: number;
  height: number;
  rgba: Uint8Array;
} {
  const width = SPRITE_COLUMNS * SPRITE_FRAME_WIDTH;
  const height = petStates.length * SPRITE_FRAME_HEIGHT;
  const rgba = new Uint8Array(width * height * 4);

  for (const state of petStates) {
    const poses = posesForState(state.id);
    for (let column = 0; column < poses.length; column += 1) {
      const frame = renderFrame(id, poses[column]);
      blit(
        rgba,
        width,
        frame,
        SPRITE_FRAME_WIDTH,
        SPRITE_FRAME_HEIGHT,
        column * SPRITE_FRAME_WIDTH,
        state.row * SPRITE_FRAME_HEIGHT,
      );
    }
  }

  return { width, height, rgba };
}

export function chibiPetJson(mascot: ChibiMascot) {
  const width = SPRITE_COLUMNS * SPRITE_FRAME_WIDTH;
  const height = petStates.length * SPRITE_FRAME_HEIGHT;
  return {
    id: `muelle-${mascot.id}`,
    slug: mascot.id,
    displayName: mascot.displayName,
    description: mascot.description,
    spriteVersionNumber: 1 as const,
    license: MUELLE_LICENSE,
    chibiOf: mascot.chibiOf,
    credit: {
      name: MUELLE_AUTHOR,
      url: MUELLE_REPO_URL,
    },
    source: {
      label: "Source: Muelle",
      project: "Muelle",
      author: MUELLE_AUTHOR,
      license: MUELLE_LICENSE,
      url: MUELLE_REPO_URL,
      homepage: MUELLE_SITE_URL,
    },
    atlas: {
      width,
      height,
      frameWidth: SPRITE_FRAME_WIDTH,
      frameHeight: SPRITE_FRAME_HEIGHT,
      states: Object.fromEntries(
        petStates.map((state) => [
          state.id,
          {
            row: state.row,
            frames: state.frames,
            frameDurationMs: Math.round(state.durationMs / state.frames),
          },
        ]),
      ),
    },
  };
}
