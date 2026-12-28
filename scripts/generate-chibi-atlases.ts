import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import sharp from "sharp";

import { chibiPetJson, composeChibiAtlas } from "../src/lib/chibi/atlas";
import { CHIBI_MASCOTS, CHIBI_PUBLIC_DIR } from "../src/lib/chibi/catalog";

const root = process.cwd();
const outRoot = path.join(root, "public", CHIBI_PUBLIC_DIR);

async function main() {
  await mkdir(outRoot, { recursive: true });

  for (const mascot of CHIBI_MASCOTS) {
    const atlas = composeChibiAtlas(mascot.id);
    const dir = path.join(outRoot, mascot.id);
    await mkdir(dir, { recursive: true });
    const png = await sharp(atlas.rgba, {
      raw: {
        width: atlas.width,
        height: atlas.height,
        channels: 4,
      },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    await writeFile(path.join(dir, "spritesheet.png"), png);
    await writeFile(
      path.join(dir, "pet.json"),
      `${JSON.stringify(chibiPetJson(mascot), null, 2)}\n`,
    );
    console.log(
      `${mascot.id}: ${atlas.width}x${atlas.height} (${png.byteLength} bytes)`,
    );
  }
}

await main();
