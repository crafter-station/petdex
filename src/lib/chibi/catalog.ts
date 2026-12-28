export const MUELLE_REPO_URL = "https://github.com/crafter-station/Muelle";
export const MUELLE_SITE_URL = "https://muelle.crafter.run";
export const MUELLE_AUTHOR = "CristianOlivera1";
export const MUELLE_LICENSE = "MIT";

export const CHIBI_PUBLIC_DIR = "chibi";

export const CHIBI_MASCOT_IDS = [
  "crab",
  "cat",
  "fox",
  "capybara",
  "mochi",
  "girl",
  "santa",
] as const;

export type ChibiMascotId = (typeof CHIBI_MASCOT_IDS)[number];

export type ChibiMascot = {
  id: ChibiMascotId;
  displayName: string;
  description: string;
  /** Existing Petdex pet this mascot is a chibi of, when one is known. */
  chibiOf: string | null;
};

/**
 * Static chibi catalog. Pairing is data-driven so maintainers can add
 * more `chibiOf` links without touching the page.
 */
export const CHIBI_MASCOTS: readonly ChibiMascot[] = [
  {
    id: "crab",
    displayName: "Crab",
    description: "Claude's crab, drawn as the Muelle dock mascot.",
    chibiOf: "claude-crab",
  },
  {
    id: "cat",
    displayName: "Cat",
    description: "A tabby cat with a curled tail and rosy cheeks.",
    chibiOf: null,
  },
  {
    id: "fox",
    displayName: "Fox",
    description: "A red fox sitting up with a bushy tail.",
    chibiOf: null,
  },
  {
    id: "capybara",
    displayName: "Capybara",
    description: "A round capybara seen three-quarters, muzzle to the right.",
    chibiOf: null,
  },
  {
    id: "mochi",
    displayName: "Mochi",
    description: "A soft white blob with mitten hands.",
    chibiOf: null,
  },
  {
    id: "girl",
    displayName: "Girl",
    description: "A chibi girl with a lavender scrunchie and white shirt.",
    chibiOf: null,
  },
  {
    id: "santa",
    displayName: "Santa",
    description: "Papá Noel in a red coat, ivory beard, and gold buckle.",
    chibiOf: null,
  },
];

export function chibiSpritesheetPath(id: ChibiMascotId): string {
  return `/${CHIBI_PUBLIC_DIR}/${id}/spritesheet.png`;
}

export function chibiPetJsonPath(id: ChibiMascotId): string {
  return `/${CHIBI_PUBLIC_DIR}/${id}/pet.json`;
}

export function chibiMascotById(id: string): ChibiMascot | undefined {
  return CHIBI_MASCOTS.find((mascot) => mascot.id === id);
}
