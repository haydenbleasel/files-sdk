// The other process in the fs adapter's two-process test: uploads to one key
// over and over, with metadata that says which body it belongs to, until its
// parent closes stdin.
import { fs } from "../../src/fs/index.js";
import { Files } from "../../src/index.js";

const [, , root = "", id = ""] = process.argv;
const files = new Files({ adapter: fs({ root }) });
const body = Buffer.alloc(Number(id) * 1000, id);
let stopped = false;

process.stdin.on("end", () => {
  stopped = true;
});
process.stdin.resume();

while (!stopped) {
  // eslint-disable-next-line no-await-in-loop -- one upload after another is the point
  await files.upload("hot", body, { metadata: { id } });
}
