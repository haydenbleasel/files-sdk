import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  getRegistry,
  getRegistryItem,
  getRegistryItems,
} from "../lib/registry";

// Emit the shadcn registry as static JSON under public/r/ so the built Blume
// site can serve the registry without a handler for each component.
// `npx shadcn add <origin>/r/<name>.json` then resolves against these files.
const OUT = path.join(process.cwd(), "public", "r");

const main = async () => {
  await mkdir(OUT, { recursive: true });

  const [license, shadcn, animations] = await Promise.all([
    readFile("../../LICENSE", "utf-8"),
    readFile("../../licenses/shadcn.txt", "utf-8"),
    readFile("../../node_modules/tw-animate-css/LICENSE", "utf-8"),
  ]);

  // Blume appends this file to its browser notices. Include the copied
  // primitives, CSS and embedded font credit outside its module graph.
  const siteNotices = [
    "Files SDK",
    license.trim(),
    "shadcn/ui components and state variants",
    shadcn.trim(),
    "tw-animate-css",
    animations.trim(),
    "Copyright 2023 The Funnel Project Authors (https://github.com/Dicotype/Funnel)",
    "This site uses DOMPurify under the Apache License 2.0.",
  ];

  await writeFile(
    "public/third-party-notices.txt",
    `${siteNotices.join("\n\n")}\n`
  );

  // Blume publishes a multi-file skill as a tarball. Serve the licensed
  // entry on its own as well for readers who request /skill.md.
  const skill = await readFile("../../skills/files-sdk/SKILL.md", "utf-8");

  if (!skill.includes(license.trim())) {
    throw new Error("Keep the skill's MIT notice in sync with LICENSE.");
  }

  await writeFile(
    "public/skill.md",
    skill.replaceAll(
      "](references/",
      "](https://github.com/haydenbleasel/files-sdk/blob/main/skills/files-sdk/references/"
    )
  );

  const registry = await getRegistry();
  await writeFile(
    path.join(OUT, "registry.json"),
    `${JSON.stringify(registry, null, 2)}\n`
  );

  const items = await getRegistryItems();
  await Promise.all(
    items.map(async (meta) => {
      const item = await getRegistryItem(meta.name);

      if (item) {
        // The CLI copies files[].content into a consumer's project. A
        // notice on the surrounding JSON would get left behind.
        for (const file of item.files) {
          file.content = `/*!\n${license.trimEnd()}\n*/\n\n${file.content}`;
        }

        await writeFile(
          path.join(OUT, `${meta.name}.json`),
          `${JSON.stringify(item, null, 2)}\n`
        );
      }
    })
  );

  // A synthetic bundle: `shadcn add .../r/all.json` installs every component in
  // one run by listing each item as a URL registryDependency. The URLs must be
  // absolute (bare names resolve against shadcn's own registry), so they point
  // at the production site regardless of where this build runs.
  const all = {
    $schema: "https://ui.shadcn.com/schema/registry-item.json",
    description: "Every files-sdk registry component in one install.",
    files: [],
    name: "all",
    registryDependencies: items.map(
      (meta) => `https://files-sdk.dev/r/${meta.name}.json`
    ),
    title: "All components",
    type: "registry:block",
  };

  await writeFile(
    path.join(OUT, "all.json"),
    `${JSON.stringify(all, null, 2)}\n`
  );

  console.log(`Wrote ${items.length + 2} registry files to public/r/`);
};

await main();
