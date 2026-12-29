import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Whether this is `bun test`, rather than `bun run test:node`. */
export const isBun = "bun" in process.versions;

const REGISTER_TS = pathToFileURL(
  path.join(import.meta.dirname, "node/register-ts.mjs")
).href;

/** A request with a stream for its body, which Node takes only as half duplex. */
export const streamRequest = (url: string, init: RequestInit): Request =>
  new Request(url, Object.assign(init, { duplex: "half" }));

/** Run a TypeScript file (relative to `test/`) in a process of its own. */
export const spawnScript = (script: string, args: string[]) =>
  spawn(process.execPath, [
    ...(isBun ? [] : ["--import", REGISTER_TS]),
    path.join(import.meta.dirname, script),
    ...args,
  ]);
