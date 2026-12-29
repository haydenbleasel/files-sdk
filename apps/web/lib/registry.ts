import { readFile } from "node:fs/promises";
import path from "node:path";

export interface RegistryFileRef {
  path: string;
  type: string;
  target?: string;
}

export interface RegistryItemMeta {
  name: string;
  type: string;
  title?: string;
  description?: string;
  dependencies?: string[];
  registryDependencies?: string[];
  files: RegistryFileRef[];
}

export interface RegistryIndex {
  $schema: string;
  name: string;
  homepage?: string;
  items: RegistryItemMeta[];
}

export type ResolvedRegistryItem = Omit<RegistryItemMeta, "files"> & {
  $schema: string;
  files: (RegistryFileRef & { content: string })[];
};

// Read from disk rather than `import`ing the JSON — the source `.tsx` files are
// read the same way, and it sidesteps the bundler's JSON-alias resolution.
const loadRegistry = async (): Promise<RegistryIndex> => {
  const raw = await readFile(
    path.join(process.cwd(), "registry.json"),
    "utf-8"
  );

  // SAFETY: `registry.json` is this app's own, written by hand to the shadcn
  // `registry.json` schema that `RegistryIndex` mirrors; it is never
  // user-supplied input.
  return JSON.parse(raw) as RegistryIndex;
};

export const getRegistryItems = async (): Promise<RegistryItemMeta[]> => {
  const registry = await loadRegistry();

  return registry.items;
};

/** The registry index (shadcn `registry.json` shape) — metadata + file paths, no content. */
export const getRegistry = async (): Promise<RegistryIndex> => {
  const registry = await loadRegistry();

  return {
    $schema: "https://ui.shadcn.com/schema/registry.json",
    homepage: registry.homepage,
    items: registry.items,
    name: registry.name,
  };
};

/**
 * `item` resolved (shadcn `registry-item.json` shape), with each file's
 * `content` inlined from disk.
 */
export const resolveRegistryItem = async (
  item: RegistryItemMeta
): Promise<ResolvedRegistryItem> => {
  const files = await Promise.all(
    item.files.map(async (file) => ({
      ...file,
      // `file.path` is always `registry/...` (see registry.json); read it from
      // the app's `registry/` folder. This runs from scripts/build-registry.ts
      // at build time, with the app root as the working directory.
      content: await readFile(
        path.join(
          process.cwd(),
          "registry",
          file.path.replace(/^registry\//u, "")
        ),
        "utf-8"
      ),
    }))
  );

  return {
    $schema: "https://ui.shadcn.com/schema/registry-item.json",
    ...item,
    files,
  };
};
