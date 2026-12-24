import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"

/**
 * Reads a refactored component/provider entry file together with all `.ts`/`.tsx` files in its
 * companion modular subdirectory, asserting the drawer is non-empty so source-level guard tests
 * never pass vacuously.
 */
export function readSidebarModuleBundle(root: string): string {
  const entryPath = path.join(root, "components/workbench/workbench-sidebar.tsx")
  const drawerDir = path.join(root, "components/workbench/sidebar")
  const drawerFiles = readdirSync(drawerDir)
    .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"))
    .toSorted()
  if (drawerFiles.length === 0) {
    throw new Error(`Expected non-empty sidebar drawer at ${drawerDir}`)
  }
  return [
    readFileSync(entryPath, "utf8"),
    ...drawerFiles.map((f) => readFileSync(path.join(drawerDir, f), "utf8")),
  ].join("\n")
}
