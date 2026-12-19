import { readFile } from "node:fs/promises";

import { Archive, Glob } from "bun";
import { z } from "zod";

import { getRegistryItems } from "../lib/registry";

const client = "dist/client";
const read = (path: string) => readFile(`${client}/${path}`, "utf-8");
const source = await readFile("../../LICENSE", "utf-8");
const license = source.trim();

const checkNotice = (name: string, content: string | undefined) => {
  if (!content?.includes(license)) {
    throw new Error(`Missing MIT notice in ${name}`);
  }
};

const notices = await read("third-party-notices.txt");
const custom = await readFile("public/third-party-notices.txt", "utf-8");

checkNotice("site notices", custom);

if (
  !notices.includes(custom.trim()) ||
  notices.includes("License text unavailable.")
) {
  throw new Error("Check the site and dependency licenses in Blume's notices.");
}

const inventory = z
  .array(z.object({ name: z.string(), version: z.string() }))
  .min(1);

const dependencies = inventory.parse(
  JSON.parse(await read("third-party-licenses.json"))
);

for (const { name, version } of dependencies) {
  if (!notices.includes(`${name} - ${version}`)) {
    throw new Error(`Missing browser notice for ${name}@${version}`);
  }
}

checkNotice("skill.md", await read("skill.md"));

const archive = new Archive(
  await readFile(`${client}/.well-known/agent-skills/files-sdk.tar.gz`)
);

const entries = await archive.files("SKILL.md");

checkNotice("archived skill", await entries.get("SKILL.md")?.text());

const component = z.object({
  files: z.array(z.object({ content: z.string(), path: z.string() })).min(1),
});

const items = await getRegistryItems();

await Promise.all(
  items.map(async (item) => {
    const { files } = component.parse(
      JSON.parse(await read(`r/${item.name}.json`))
    );

    for (const file of files) {
      checkNotice(file.path, file.content);
    }
  })
);

const pages = ["index.html", "docs/index.html", "privacy/index.html"];

await Promise.all(
  pages.map(async (page) => {
    const html = await read(page);

    for (const href of ["/privacy", "/third-party-notices.txt"]) {
      if (!html.includes(`href="${href}"`)) {
        throw new Error(`Missing ${href} link on ${page}`);
      }
    }
  })
);

// Blume generates the endpoint and passes the disclosure to the browser as
// page data. Check both before deploying.
const handler = await readFile(".blume/src/pages/api/ask.ts", "utf-8");

if (
  handler.includes('console.error("Assistant provider error:", error)') ||
  !/"store"\s*:\s*false/u.test(handler)
) {
  throw new Error("Check the Blume assistant logging and storage settings.");
}

const scripts = new Glob("_astro/assistant.*.js");
let disclosed = false;

for await (const script of scripts.scan(client)) {
  const js = await read(script);

  if (
    js.includes("data-blume-assistant-disclosure") &&
    js.includes("aria-describedby")
  ) {
    disclosed = true;
    break;
  }
}

const docs = await read("docs/index.html");

if (
  !disclosed ||
  !docs.includes("OpenAI processes your chat and attached code.")
) {
  throw new Error("Check the privacy notice in Blume's assistant.");
}
