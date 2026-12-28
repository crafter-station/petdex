/**
 * Pixel-art grids and renderer ported from Muelle (MIT).
 * Source: https://github.com/crafter-station/Muelle
 * Author: CristianOlivera1 / Muelle contributors
 * Original files: apps/dock/src/mascot/{art,crab,cat,fox,capybara,mochi,girl,santa}.rs
 *
 * Art is used as-is: no redraw, nearest-neighbour integer scaling only.
 */

import type { ChibiMascotId } from "@/lib/chibi/catalog";

export type MuelleFace = "neutral" | "happy" | "love" | "sad" | "sleep";

type Mark = readonly [row: number, column: number, cell: string];
type Patch = readonly [top: number, left: number, rows: readonly string[]];
type FaceMarks = {
  both: readonly Mark[];
  asIs: readonly Mark[];
};

type PetDef = {
  half: readonly string[];
  patches: readonly Patch[];
  step: readonly Patch[];
  face: (face: MuelleFace) => FaceMarks;
  pose: (face: MuelleFace, step: boolean) => readonly Patch[];
};

const PET_WIDTH = 26;
const PET_MIRROR = 23;
const CRAB_WIDTH = 22;

function still(_face: MuelleFace, _step: boolean): readonly Patch[] {
  return [];
}

function color(cell: string): readonly [number, number, number] | null {
  switch (cell) {
    case "k":
    case "e":
      return [43, 20, 18];
    case "o":
      return [232, 116, 64];
    case "h":
      return [255, 214, 160];
    case "d":
      return [204, 84, 44];
    case "p":
      return [244, 140, 140];
    case "m":
      return [226, 70, 60];
    case "b":
      return [70, 160, 235];
    case "B":
      return [170, 215, 250];
    case "r":
      return [236, 72, 72];
    case "R":
      return [255, 150, 150];
    case "z":
      return [235, 238, 245];
    case "O":
      return [246, 170, 78];
    case "S":
      return [228, 132, 46];
    case "c":
      return [255, 241, 222];
    case "n":
      return [242, 138, 150];
    case "w":
      return [255, 255, 255];
    case "t":
      return [255, 216, 160];
    case "F":
      return [238, 112, 38];
    case "f":
      return [212, 86, 24];
    case "y":
      return [255, 222, 186];
    case "L":
      return [110, 52, 34];
    case "A":
      return [226, 150, 86];
    case "a":
      return [208, 128, 70];
    case "M":
      return [160, 94, 58];
    case "u":
      return [204, 120, 86];
    case "U":
      return [140, 82, 54];
    case "W":
      return [246, 245, 252];
    case "V":
      return [229, 226, 250];
    case "v":
      return [206, 199, 240];
    case "H":
      return [58, 36, 64];
    case "I":
      return [150, 104, 150];
    case "K":
      return [255, 228, 210];
    case "J":
      return [247, 202, 182];
    case "X":
      return [88, 62, 110];
    case "P":
      return [156, 118, 220];
    case "Q":
      return [186, 160, 240];
    case "C":
      return [255, 63, 39];
    case "D":
      return [215, 36, 28];
    case "E":
      return [255, 97, 67];
    case "G":
      return [255, 198, 56];
    case "N":
      return [255, 182, 122];
    case "j":
      return [255, 246, 234];
    case "s":
      return [231, 215, 204];
    case "g":
      return [255, 142, 132];
    case "q":
      return [24, 22, 30];
    case "x":
      return [240, 70, 140];
    case "T":
      return [255, 170, 205];
    case "Y":
      return [255, 206, 60];
    case "Z":
      return [236, 160, 30];
    case "l":
      return [120, 190, 80];
    case "i":
      return [70, 130, 50];
    default:
      return null;
  }
}

function applyPatches(grid: string[][], patches: readonly Patch[]) {
  for (const [top, left, rows] of patches) {
    for (let y = 0; y < rows.length; y += 1) {
      const row = rows[y];
      for (let x = 0; x < row.length; x += 1) {
        const cell = row[x];
        if (cell === ".") continue;
        grid[top + y][left + x] = cell === " " ? "." : cell;
      }
    }
  }
}

function petBody(pet: PetDef, face: MuelleFace, step: boolean): string[][] {
  const grid = pet.half.map((half) => {
    if (half.length === PET_WIDTH) return half.split("");
    const row = Array.from({ length: PET_WIDTH }, () => ".");
    for (let column = 0; column < half.length; column += 1) {
      row[column] = half[column];
      row[PET_MIRROR - column] = half[column];
    }
    return row;
  });
  applyPatches(grid, pet.patches);
  if (step) applyPatches(grid, pet.step);
  applyPatches(grid, pet.pose(face, step));
  return grid;
}

function petGrid(pet: PetDef, face: MuelleFace, step: boolean): string[][] {
  const grid = petBody(pet, face, step);
  const { both, asIs } = pet.face(face);
  for (const [row, column, cell] of both) {
    grid[row][column] = cell;
    grid[row][PET_MIRROR - column] = cell;
  }
  for (const [row, column, cell] of asIs) {
    grid[row][column] = cell;
  }
  return grid;
}

const CRAB_BODY = [
  "....kkkkkkkkkkkkkk....",
  "...khhooooooooooook...",
  "...khoooooooooooook...",
  "...kooooooooooooook...",
  "...kooooooooooooook...",
  "kkkkooooooooooooookkkk",
  "kooooooooooooooooooook",
  "kooooooooooooooooooook",
  "kkkkooooooooooooookkkk",
  "...kooooooooooooook...",
  "...kooooooooooooook...",
  "...kddddddddddddddk...",
];

const CRAB_LEGS: readonly (readonly string[])[] = [
  [
    "...kddkkddkkddkkddk...",
    "...kddkkddkkddkkddk...",
    "...kkkkkkkkkkkkkkkk...",
  ],
  [
    "...kddkkddkkddkkddk...",
    "...kkkkkddkkkkkkddk...",
    ".......kkkk....kkkk...",
  ],
];

function crabMarks(face: MuelleFace): readonly Mark[] {
  switch (face) {
    case "neutral":
      return [
        [5, 7, "e"],
        [6, 7, "e"],
        [7, 7, "e"],
        [5, 14, "e"],
        [6, 14, "e"],
        [7, 14, "e"],
      ];
    case "happy":
      return [
        [6, 6, "e"],
        [5, 7, "e"],
        [6, 8, "e"],
        [6, 13, "e"],
        [5, 14, "e"],
        [6, 15, "e"],
        [7, 10, "e"],
        [7, 11, "e"],
        [8, 10, "m"],
        [8, 11, "m"],
      ];
    case "love":
      return [
        [5, 6, "e"],
        [6, 7, "e"],
        [7, 6, "e"],
        [5, 15, "e"],
        [6, 14, "e"],
        [7, 15, "e"],
        [7, 4, "p"],
        [7, 5, "p"],
        [7, 16, "p"],
        [7, 17, "p"],
      ];
    case "sad":
      return [
        [6, 6, "e"],
        [7, 7, "e"],
        [6, 8, "e"],
        [6, 13, "e"],
        [7, 14, "e"],
        [6, 15, "e"],
        [8, 15, "b"],
        [9, 15, "b"],
      ];
    case "sleep":
      return [
        [6, 6, "e"],
        [6, 7, "e"],
        [6, 8, "e"],
        [6, 13, "e"],
        [6, 14, "e"],
        [6, 15, "e"],
        [8, 10, "m"],
        [8, 11, "m"],
      ];
    default: {
      const _exhaustive: never = face;
      return _exhaustive;
    }
  }
}

function crabGrid(face: MuelleFace, step: boolean): string[][] {
  const legs = CRAB_LEGS[step ? 1 : 0];
  const grid = [...CRAB_BODY, ...legs].map((row) => {
    const cells = row.split("");
    while (cells.length < CRAB_WIDTH) cells.push(".");
    return cells;
  });
  for (const [row, column, cell] of crabMarks(face)) {
    grid[row][column] = cell;
  }
  return grid;
}

const CAT_CHEEK: readonly Mark[] = [
  [11, 5, "p"],
  [11, 6, "p"],
];
const CAT_OMEGA: readonly Mark[] = [
  [11, 9, "e"],
  [11, 11, "e"],
  [11, 12, "e"],
  [11, 14, "e"],
  [12, 10, "e"],
  [12, 13, "e"],
];
const CAT_OPEN: readonly Mark[] = [
  [11, 10, "e"],
  [11, 11, "e"],
  [11, 12, "e"],
  [11, 13, "e"],
  [12, 10, "e"],
  [12, 11, "m"],
  [12, 12, "m"],
  [12, 13, "e"],
  [13, 11, "e"],
  [13, 12, "e"],
];

const CAT: PetDef = {
  half: [
    ".....kk.....",
    "....kOnk....",
    "....kOnnkkkk",
    "...kOOnOSOSO",
    "..kOOOOOSOSO",
    "..kOOOOOOOOO",
    "..kOOOcccccc",
    "..kOOccccccc",
    "..kOcccccccc",
    "kkkOcccccccc",
    "..kOcccccccc",
    "kkkOcccccccc",
    "..kOcccccccc",
    "..kOOccccccc",
    "..kOOccccccc",
    "...kOOcccccc",
    "...kOOkccckc",
    "...kkkkccckk",
    "......kkkk..",
  ],
  patches: [
    [4, 4, ["ww", "w."]],
    [12, 21, ["..kk.", ".kOtk", ".ktOk", ".kOOk", "OOOk.", "kkk.."]],
  ],
  step: [[17, 6, ["kkkk", "    "]]],
  face: catFace,
  pose: still,
};

function catFace(face: MuelleFace): FaceMarks {
  switch (face) {
    case "neutral":
      return {
        both: [[8, 7, "e"], [9, 7, "e"], [10, 7, "e"], ...CAT_CHEEK],
        asIs: CAT_OMEGA,
      };
    case "happy":
      return {
        both: [
          [9, 5, "e"],
          [8, 6, "e"],
          [8, 7, "e"],
          [9, 8, "e"],
          ...CAT_CHEEK,
        ],
        asIs: CAT_OPEN,
      };
    case "love":
      return {
        both: [
          [8, 6, "e"],
          [8, 7, "e"],
          [9, 8, "e"],
          [10, 6, "e"],
          [10, 7, "e"],
          ...CAT_CHEEK,
        ],
        asIs: CAT_OPEN,
      };
    case "sad":
      return {
        both: [
          [9, 5, "e"],
          [10, 6, "e"],
          [10, 7, "e"],
          [9, 8, "e"],
          ...CAT_CHEEK,
        ],
        asIs: [
          [12, 10, "e"],
          [11, 11, "e"],
          [11, 12, "e"],
          [12, 13, "e"],
          [11, 15, "b"],
          [12, 15, "b"],
        ],
      };
    case "sleep":
      return {
        both: [[9, 6, "e"], [9, 7, "e"], [9, 8, "e"], ...CAT_CHEEK],
        asIs: [
          [11, 11, "e"],
          [11, 12, "e"],
          [12, 10, "e"],
          [12, 11, "p"],
          [12, 12, "p"],
          [12, 13, "e"],
          [13, 11, "e"],
          [13, 12, "e"],
        ],
      };
    default: {
      const _exhaustive: never = face;
      return _exhaustive;
    }
  }
}

const FOX_SMILE: readonly Mark[] = [
  [9, 11, "e"],
  [9, 12, "e"],
  [10, 10, "e"],
  [11, 11, "e"],
  [11, 12, "e"],
  [10, 13, "e"],
];
const FOX_OPEN: readonly Mark[] = [
  [9, 11, "e"],
  [9, 12, "e"],
  [10, 10, "e"],
  [10, 11, "e"],
  [10, 12, "e"],
  [10, 13, "e"],
  [11, 10, "e"],
  [11, 11, "m"],
  [11, 12, "m"],
  [11, 13, "e"],
];

const FOX: PetDef = {
  half: [
    "..kk........",
    "..kykk......",
    "..kyyFk.....",
    "..kyyyFkkkkk",
    "..kyyFFFFFFF",
    "..kyFFFFFFFF",
    ".kFFFFFFFFFF",
    "kFFFFFFFFFFF",
    "kcFFFFFFFFFF",
    ".kccFFFFFFFc",
    "kccccFFFFccc",
    ".kcccccccccc",
    "...kkkkkkkkk",
    "....kFFccccc",
    "....kFFccccc",
    "....kFFFcccc",
    "...kFFFFcccc",
    "...kFFFFcccc",
    "...kFFFFLLcc",
    "...kFFFFLLcc",
    "...kFFFFLLcc",
    "...kkkkkkkkk",
  ],
  patches: [
    [
      12,
      18,
      [
        ".....kk.",
        "....kwwk",
        "...kwwwk",
        "..kFwwck",
        "..kFFcck",
        ".kFFFFfk",
        "kFFFFFfk",
        "kFFFFffk",
        "kFFFFfk.",
        "kkkkkk..",
      ],
    ],
  ],
  step: [[20, 8, ["kk", "  "]]],
  face: foxFace,
  pose: still,
};

function foxFace(face: MuelleFace): FaceMarks {
  switch (face) {
    case "neutral":
      return {
        both: [
          [6, 7, "e"],
          [7, 7, "e"],
          [8, 7, "e"],
        ],
        asIs: FOX_SMILE,
      };
    case "happy":
      return {
        both: [
          [7, 5, "e"],
          [6, 6, "e"],
          [6, 7, "e"],
          [7, 8, "e"],
        ],
        asIs: FOX_OPEN,
      };
    case "love":
      return {
        both: [
          [6, 6, "e"],
          [6, 7, "e"],
          [7, 8, "e"],
          [8, 6, "e"],
          [8, 7, "e"],
          [10, 4, "p"],
          [10, 5, "p"],
        ],
        asIs: FOX_OPEN,
      };
    case "sad":
      return {
        both: [
          [7, 5, "e"],
          [8, 6, "e"],
          [8, 7, "e"],
          [7, 8, "e"],
        ],
        asIs: [
          [9, 11, "e"],
          [9, 12, "e"],
          [11, 10, "e"],
          [10, 11, "e"],
          [10, 12, "e"],
          [11, 13, "e"],
          [9, 16, "b"],
          [10, 16, "b"],
        ],
      };
    case "sleep":
      return {
        both: [
          [7, 5, "e"],
          [7, 6, "e"],
          [7, 7, "e"],
          [7, 8, "e"],
        ],
        asIs: [
          [9, 11, "e"],
          [9, 12, "e"],
          [10, 11, "e"],
          [10, 12, "e"],
          [11, 10, "e"],
          [11, 11, "m"],
          [11, 12, "m"],
          [11, 13, "e"],
        ],
      };
    default: {
      const _exhaustive: never = face;
      return _exhaustive;
    }
  }
}

const CAPYBARA_NOSE: readonly Mark[] = [
  [7, 15, "e"],
  [7, 18, "e"],
];
const CAPYBARA_FAR_EYE: Mark = [7, 21, "e"];
const CAPYBARA_OPEN: readonly Mark[] = [
  [9, 15, "e"],
  [9, 16, "e"],
  [9, 17, "e"],
  [9, 18, "e"],
  [10, 15, "e"],
  [10, 16, "m"],
  [10, 17, "m"],
  [10, 18, "e"],
  [11, 16, "e"],
  [11, 17, "e"],
];

const CAPYBARA: PetDef = {
  half: [
    "......kk....",
    ".....kuuk...",
    "....kkuAkkkk",
    "...kAAAAAAAA",
    "..kAAAAAAAAA",
    "..kAAAAAAAAA",
    ".kAAAAAAAAAA",
    ".kAAAAAAAAAA",
    ".kAAAAAAAAAA",
    ".kAAAAAAAAAA",
    ".kAAAAAAAAAA",
    ".kAAAAAAAAAA",
    ".kAaaaaaaaaa",
    ".kAAAAAAAAAA",
    "kAAAAAAAAAAA",
    "kAAAAAAAAAAA",
    "kAAAAAAAAAAA",
    "kAAAAAUUAAAA",
    "kAAAAUUUUAAA",
    ".kAAAUUUUAAA",
    "..kkkkkkkkkk",
  ],
  patches: [
    [4, 5, ["hh"]],
    [
      5,
      13,
      [
        "..MMMM..",
        ".MMMMMM.",
        "MMMMMMMM",
        "MMMMMMMM",
        "MMMMMMMM",
        ".MMMMMM.",
        "..MMMM..",
      ],
    ],
  ],
  step: [[16, 5, [".UU.", "UUUU", "UUUU", "AAAA"]]],
  face: capybaraFace,
  pose: still,
};

function capybaraFace(face: MuelleFace): FaceMarks {
  switch (face) {
    case "neutral":
      return {
        both: [],
        asIs: [
          CAPYBARA_NOSE[0],
          CAPYBARA_NOSE[1],
          CAPYBARA_FAR_EYE,
          [7, 6, "e"],
          [8, 6, "e"],
          [9, 6, "e"],
          [10, 3, "p"],
          [10, 4, "p"],
          [9, 15, "e"],
          [10, 16, "e"],
          [10, 17, "e"],
          [9, 18, "e"],
        ],
      };
    case "happy":
      return {
        both: [],
        asIs: [
          CAPYBARA_NOSE[0],
          CAPYBARA_NOSE[1],
          CAPYBARA_FAR_EYE,
          [8, 4, "e"],
          [7, 5, "e"],
          [7, 6, "e"],
          [8, 7, "e"],
          ...CAPYBARA_OPEN,
        ],
      };
    case "love":
      return {
        both: [],
        asIs: [
          CAPYBARA_NOSE[0],
          CAPYBARA_NOSE[1],
          CAPYBARA_FAR_EYE,
          [8, 4, "e"],
          [7, 5, "e"],
          [7, 6, "e"],
          [8, 7, "e"],
          [10, 3, "p"],
          [10, 4, "p"],
          ...CAPYBARA_OPEN,
        ],
      };
    case "sad":
      return {
        both: [],
        asIs: [
          CAPYBARA_NOSE[0],
          CAPYBARA_NOSE[1],
          CAPYBARA_FAR_EYE,
          [8, 4, "e"],
          [9, 5, "e"],
          [9, 6, "e"],
          [8, 7, "e"],
          [10, 6, "b"],
          [11, 6, "b"],
          [10, 15, "e"],
          [9, 16, "e"],
          [9, 17, "e"],
          [10, 18, "e"],
        ],
      };
    case "sleep":
      return {
        both: [],
        asIs: [
          CAPYBARA_NOSE[0],
          CAPYBARA_NOSE[1],
          [8, 20, "e"],
          [8, 21, "e"],
          [8, 4, "e"],
          [8, 5, "e"],
          [8, 6, "e"],
          [8, 7, "e"],
          [9, 16, "m"],
          [9, 17, "m"],
        ],
      };
    default: {
      const _exhaustive: never = face;
      return _exhaustive;
    }
  }
}

const MOCHI_HAND = [".kkk.", "kWWWk", "kWWWk", "kVVVk", ".kkk."];

const MOCHI: PetDef = {
  half: [
    "......kkkkkk",
    "....kkWWWWWW",
    "...kWWWWWWWW",
    "..kWWWWWWWWW",
    "..kWWWWWWWWW",
    "..kWWWWWWWWW",
    "..kWWWWWWWWW",
    "..kWWWWWWWWW",
    "..kWWWWWWWWW",
    "..kWWWWWWWWW",
    "..kVWWWWWWWW",
    "..kVVWWWWWWW",
    "..kVVVVVVVVV",
    "...kvvvvvvvv",
    "....kkkkkkkk",
  ],
  patches: [
    [2, 5, ["ww"]],
    [3, 4, ["w"]],
  ],
  step: [],
  face: mochiFace,
  pose: mochiPose,
};

function mochiPose(face: MuelleFace, step: boolean): readonly Patch[] {
  if (face === "happy") {
    return step
      ? [
          [5, 0, MOCHI_HAND],
          [6, 19, MOCHI_HAND],
        ]
      : [
          [6, 0, MOCHI_HAND],
          [6, 19, MOCHI_HAND],
        ];
  }
  if (face === "neutral") {
    return step ? [[9, 7, MOCHI_HAND]] : [[10, 7, MOCHI_HAND]];
  }
  return step
    ? [
        [9, 0, MOCHI_HAND],
        [10, 19, MOCHI_HAND],
      ]
    : [
        [10, 0, MOCHI_HAND],
        [10, 19, MOCHI_HAND],
      ];
}

function mochiFace(face: MuelleFace): FaceMarks {
  switch (face) {
    case "neutral":
      return {
        both: [
          [7, 8, "e"],
          [7, 9, "e"],
          [8, 8, "e"],
          [8, 9, "e"],
        ],
        asIs: [],
      };
    case "happy":
      return {
        both: [
          [8, 6, "e"],
          [7, 7, "e"],
          [7, 8, "e"],
          [8, 9, "e"],
        ],
        asIs: [],
      };
    case "love":
      return {
        both: [
          [6, 8, "e"],
          [7, 8, "e"],
          [9, 6, "p"],
          [9, 7, "p"],
        ],
        asIs: [],
      };
    case "sad":
      return {
        both: [
          [7, 6, "e"],
          [8, 7, "e"],
          [8, 8, "e"],
          [7, 9, "e"],
        ],
        asIs: [
          [9, 15, "b"],
          [10, 15, "b"],
        ],
      };
    case "sleep":
      return {
        both: [
          [8, 6, "e"],
          [8, 7, "e"],
          [8, 8, "e"],
        ],
        asIs: [],
      };
    default: {
      const _exhaustive: never = face;
      return _exhaustive;
    }
  }
}

const GIRL_FIST = [".kkk.", "kKKKk", "kKJKk", ".kkk."];
const GIRL_PALM = [".kk.", "kKKk", "kKJk", ".kk."];

const GIRL: PetDef = {
  half: [
    "....kkkkk.................",
    "...kHHHHHkkkkkkkk.........",
    "..kHHIIHHHHHHHHHHkk.......",
    "..kHHHIHHHHHHHHHHHHk......",
    "..kHHHHHHHHHHHHIHHHHk.....",
    "..kQHHHHHHQHHIIHHHHHHk....",
    "...kQPHHPQHHIHHHHHHHHHk...",
    "....kHQQHHHHHHHHHHHHHHk...",
    "..kkHHHHHHHHHHHHHHHHHHHk..",
    ".kHkHHHHHHHHHHHHHHHHHHHk..",
    "kHHkHHHHHHHHHKKHHKHHHHHk..",
    "kHHkHHHHHHHKKKKKKKKHHHHk..",
    "kHHkHHHHHHKKKKKKKKKKHHHk..",
    "kHHHkHHHHHKKKKKKKKKKHHk...",
    "kHHHkHHHKKKKKKKKKKKKHHk...",
    "kHHHHkHHJKKKKKKKKKKKHk....",
    ".kHHHHkHHKKKKKKKKKKKk.....",
    "..kHHk.kHKKKKKKKKKKk......",
    "...kk...kkHKKKKKKkk.......",
    "........kkkkkJJJJkk.......",
    "......kkWWWWkKKKKkWkk.....",
    ".....kWWWWWPWkKKkWPWWk....",
    ".....kWWWWPWWWkkWWPWWk....",
    ".....kWWWWPWWWWWWWPWWk....",
    ".....kVVVVVVVVVVVVVVVk....",
    "......kkkkkkkkkkkkkkk.....",
  ],
  patches: [],
  step: [],
  face: girlFace,
  pose: girlPose,
};

function girlPose(face: MuelleFace, step: boolean): readonly Patch[] {
  switch (face) {
    case "happy":
      return step
        ? [
            [18, 6, GIRL_FIST],
            [19, 17, GIRL_FIST],
          ]
        : [
            [19, 6, GIRL_FIST],
            [19, 17, GIRL_FIST],
          ];
    case "love":
      return step
        ? [
            [15, 8, GIRL_PALM],
            [16, 18, GIRL_PALM],
          ]
        : [
            [16, 8, GIRL_PALM],
            [16, 18, GIRL_PALM],
          ];
    case "sad":
      return step ? [[15, 16, GIRL_FIST]] : [[16, 16, GIRL_FIST]];
    case "neutral":
    case "sleep":
      return step
        ? [
            [20, 8, GIRL_FIST],
            [21, 15, GIRL_FIST],
          ]
        : [
            [21, 8, GIRL_FIST],
            [21, 15, GIRL_FIST],
          ];
    default: {
      const _exhaustive: never = face;
      return _exhaustive;
    }
  }
}

function girlFace(face: MuelleFace): FaceMarks {
  switch (face) {
    case "neutral":
      return {
        both: [],
        asIs: [
          [12, 11, "w"],
          [12, 12, "e"],
          [13, 11, "X"],
          [13, 12, "e"],
          [14, 11, "e"],
          [14, 12, "e"],
          [12, 17, "w"],
          [12, 18, "e"],
          [13, 17, "X"],
          [13, 18, "e"],
          [14, 17, "e"],
          [14, 18, "e"],
          [15, 10, "p"],
          [15, 11, "p"],
          [15, 18, "p"],
          [15, 19, "p"],
          [16, 13, "e"],
          [17, 14, "e"],
          [17, 15, "e"],
          [16, 16, "e"],
        ],
      };
    case "happy":
      return {
        both: [],
        asIs: [
          [13, 10, "e"],
          [12, 11, "e"],
          [12, 12, "e"],
          [13, 13, "e"],
          [13, 16, "e"],
          [12, 17, "e"],
          [12, 18, "e"],
          [13, 19, "e"],
          [15, 10, "p"],
          [15, 11, "p"],
          [15, 18, "p"],
          [15, 19, "p"],
          [15, 13, "e"],
          [15, 14, "e"],
          [15, 15, "e"],
          [15, 16, "e"],
          [16, 13, "e"],
          [16, 14, "m"],
          [16, 15, "m"],
          [16, 16, "e"],
          [17, 14, "e"],
          [17, 15, "e"],
        ],
      };
    case "love":
      return {
        both: [],
        asIs: [
          [13, 10, "e"],
          [12, 11, "e"],
          [12, 12, "e"],
          [13, 13, "e"],
          [13, 16, "e"],
          [12, 17, "e"],
          [12, 18, "e"],
          [13, 19, "e"],
          [14, 10, "p"],
          [14, 11, "p"],
          [15, 11, "p"],
          [14, 18, "p"],
          [14, 19, "p"],
          [15, 18, "p"],
          [16, 13, "e"],
          [17, 14, "e"],
          [17, 15, "e"],
          [16, 16, "e"],
        ],
      };
    case "sad":
      return {
        both: [],
        asIs: [
          [11, 11, "e"],
          [12, 12, "e"],
          [13, 11, "X"],
          [13, 12, "e"],
          [14, 11, "e"],
          [14, 12, "e"],
          [11, 18, "e"],
          [12, 17, "e"],
          [13, 17, "e"],
          [13, 18, "X"],
          [14, 17, "e"],
          [14, 18, "e"],
          [16, 14, "e"],
          [16, 15, "e"],
          [13, 20, "b"],
          [14, 20, "b"],
        ],
      };
    case "sleep":
      return {
        both: [],
        asIs: [
          [13, 10, "e"],
          [14, 11, "e"],
          [14, 12, "e"],
          [13, 13, "e"],
          [13, 16, "e"],
          [14, 17, "e"],
          [14, 18, "e"],
          [13, 19, "e"],
          [15, 10, "p"],
          [15, 11, "p"],
          [15, 18, "p"],
          [15, 19, "p"],
          [16, 14, "m"],
          [16, 15, "m"],
        ],
      };
    default: {
      const _exhaustive: never = face;
      return _exhaustive;
    }
  }
}

const SANTA_HAND = [
  ".kk..",
  "kNNk.",
  ".kNNk",
  "..kk.",
  ".kjk.",
  "kCCk.",
  "kCDk.",
  ".kk..",
];
const SANTA_CLEAR_ARM = ["     ", "     ", "     ", "     ", "     "];

const SANTA: PetDef = {
  half: [
    "..........kkkkkk..........",
    "........kkEEEECCkk........",
    ".......kEECCCCCCCkk.......",
    "......kECCCCCCCCCCkk......",
    ".....kECCCCCCCCCCCCkk.....",
    "....kECCCCCCCCCCCCCCkk....",
    "...kECCCCCCCCDDCCCCCCCk...",
    "...kCDDDDDDDDDkDCCkkjjk...",
    "..kkjjjjjjjjjjjjjjk.jjjjk.",
    "..kjjjjjjjjjjjjjjjjk.jjsk.",
    "..ksssssssssssssssskj.kk..",
    "..kkjNNNNNNNNNNNNNNkk.....",
    ".kNkjNNNNNNNNNNNNNNkNk....",
    ".kNkjNNNNNNNNNNNNNNkNk....",
    ".kkkjNggNNNNNNNNggjkkk....",
    "..kjjjjjjjjNNjjjjjjjk.....",
    "..kjjjjjjjssjjjjjjjjk.....",
    "..kjjjjjssjjssjjjjjjk.....",
    "...ksjjjjjjjjjjjjjjsk.....",
    "...kssjjjjjjjjjjjjssk.....",
    "...kCssjjjjjjjjjjssCk.....",
    "..kCCCssjjjjjjssCCCCk.....",
    "..kECCCCssssssCCCCCDk.....",
    ".kECCCkCCCCCCCCCCkCDk.....",
    ".kjjjjkCCCGGGGCCCkjjjk....",
    ".ksssskkkkGkkGkkkkkssk....",
    "..kNNkCCCCGGGGkCCCCkNNk...",
    "..kkkkDCCCCCCCCCCCCkkkk...",
    "......kkkk....kkkk........",
  ],
  patches: [],
  step: [[27, 6, ["kkkk", "    "]]],
  face: santaFace,
  pose: santaPose,
};

function santaPose(face: MuelleFace, step: boolean): readonly Patch[] {
  if (face === "happy" || face === "love") {
    return [
      [23, 21, SANTA_CLEAR_ARM],
      [step ? 17 : 18, 21, SANTA_HAND],
    ];
  }
  return [];
}

function santaFace(face: MuelleFace): FaceMarks {
  const neutralEyes: readonly Mark[] = [
    [11, 8, "e"],
    [11, 9, "e"],
    [12, 8, "e"],
    [12, 9, "e"],
    [13, 8, "e"],
    [13, 9, "e"],
  ];
  const happyEyes: readonly Mark[] = [
    [12, 7, "e"],
    [11, 8, "e"],
    [11, 9, "e"],
    [12, 10, "e"],
  ];
  switch (face) {
    case "neutral":
      return {
        both: neutralEyes,
        asIs: [
          [17, 11, "s"],
          [17, 12, "s"],
        ],
      };
    case "happy":
      return {
        both: happyEyes,
        asIs: [
          [17, 10, "e"],
          [17, 11, "e"],
          [17, 12, "e"],
          [17, 13, "e"],
          [18, 11, "m"],
          [18, 12, "m"],
        ],
      };
    case "love":
      return {
        both: happyEyes,
        asIs: [
          [13, 6, "g"],
          [13, 7, "g"],
          [13, 16, "g"],
          [13, 17, "g"],
          [17, 11, "m"],
          [17, 12, "m"],
        ],
      };
    case "sad":
      return {
        both: [
          [11, 7, "e"],
          [12, 8, "e"],
          [11, 9, "e"],
        ],
        asIs: [
          [13, 17, "b"],
          [14, 17, "B"],
          [17, 11, "e"],
          [17, 12, "e"],
        ],
      };
    case "sleep":
      return {
        both: [
          [12, 7, "e"],
          [12, 8, "e"],
          [12, 9, "e"],
        ],
        asIs: [
          [17, 11, "m"],
          [17, 12, "m"],
        ],
      };
    default: {
      const _exhaustive: never = face;
      return _exhaustive;
    }
  }
}

const PETS: Record<Exclude<ChibiMascotId, "crab">, PetDef> = {
  cat: CAT,
  fox: FOX,
  capybara: CAPYBARA,
  mochi: MOCHI,
  girl: GIRL,
  santa: SANTA,
};

export function mascotGrid(
  id: ChibiMascotId,
  face: MuelleFace,
  step: boolean,
): string[][] {
  if (id === "crab") return crabGrid(face, step);
  return petGrid(PETS[id], face, step);
}

export function mascotCellSize(id: ChibiMascotId): {
  columns: number;
  rows: number;
} {
  if (id === "crab") {
    return {
      columns: CRAB_WIDTH,
      rows: CRAB_BODY.length + CRAB_LEGS[0].length,
    };
  }
  return { columns: PET_WIDTH, rows: PETS[id].half.length };
}

export type PaintedGrid = {
  width: number;
  height: number;
  rgba: Uint8Array;
};

export function paintGrid(grid: string[][], cell: number): PaintedGrid {
  const columns = grid.reduce((max, row) => Math.max(max, row.length), 0);
  const width = columns * cell;
  const height = grid.length * cell;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < grid.length; y += 1) {
    const row = grid[y];
    for (let x = 0; x < row.length; x += 1) {
      const rgb = color(row[x]);
      if (!rgb) continue;
      const [r, g, b] = rgb;
      for (let dy = 0; dy < cell; dy += 1) {
        const line = (y * cell + dy) * width;
        for (let dx = 0; dx < cell; dx += 1) {
          const at = (line + x * cell + dx) * 4;
          rgba[at] = r;
          rgba[at + 1] = g;
          rgba[at + 2] = b;
          rgba[at + 3] = 255;
        }
      }
    }
  }
  return { width, height, rgba };
}
