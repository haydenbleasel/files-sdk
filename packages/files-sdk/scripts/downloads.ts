#!/usr/bin/env bun
import { setTimeout as sleep } from "node:timers/promises";

import { recordSnapshot } from "./download-history";

// bun run downloads <file.jsonl>
// The Metrics workflow runs this weekly against the `metrics` branch.
const [file] = process.argv.slice(2);

if (!file) {
  throw new Error("Pass the .jsonl file to add this week's snapshot to");
}

const token = process.env.GITHUB_TOKEN;

console.log(
  await recordSnapshot({
    // Runners share IP addresses, so GitHub's anonymous limit is often used up.
    fetch: (url) =>
      token && url.startsWith("https://api.github.com/")
        ? fetch(url, { headers: { authorization: `Bearer ${token}` } })
        : fetch(url),
    file,
    sleep,
  })
);
