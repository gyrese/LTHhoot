import { mkdir, readdir, stat, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import sharp from "sharp"

const root = new URL("../../web/public/", import.meta.url)
const output = new URL("pets-lite/", root)
const previews = {}
await mkdir(output, { recursive: true })

// Keep the 8 × 9 animation grid intact, with 96 × 104 px frames.
for (const entry of await readdir(new URL("pets/", root), {
  withFileTypes: true,
})) {
  if (!entry.isDirectory()) continue
  const folder = new URL(`pets/${entry.name}/`, root)
  const sheet = (await readdir(folder)).find((name) =>
    /^spritesheet\.(webp|png)$/u.test(name),
  )
  if (!sheet) continue
  const source = new URL(sheet, folder)
  const preview = await sharp(fileURLToPath(source))
    .extract({ left: 0, top: 0, width: 192, height: 208 })
    .resize(60, 65)
    .webp({ quality: 80 })
    .toBuffer()
  previews[`/pets/${entry.name}/${sheet}`] =
    `data:image/webp;base64,${preview.toString("base64")}`
  const target = new URL(`${entry.name}.webp`, output)
  const previous = await stat(target).catch(() => null)
  if (previous?.size && previous.mtimeMs >= (await stat(source)).mtimeMs)
    continue
  await sharp(fileURLToPath(source))
    .resize(768, 936, { fit: "fill" })
    .webp({ quality: 82, effort: 2 })
    .toFile(fileURLToPath(target))
}

if (!Object.keys(previews).length) throw new Error("Missing avatar sheets")
await writeFile(
  new URL("../src/features/game/utils/avatar-previews.gen.json", root),
  JSON.stringify(previews),
)
