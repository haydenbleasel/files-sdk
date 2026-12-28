import { describe, expect, test } from "bun:test";

import {
  resolvedKeySegments,
  resolvesUnder,
} from "../src/internal/key-prefix.js";

describe("resolvedKeySegments", () => {
  test("case-folds, splits on both separators, and resolves dot segments", () => {
    expect(resolvedKeySegments("A/./b\\C//../d")).toEqual(["a", "b", "d"]);
    expect(resolvedKeySegments("/../x")).toEqual(["x"]);
    expect(resolvedKeySegments("")).toEqual([]);
  });

  test("a disguised dot segment is a name, not a climb", () => {
    // No backend climbs through one, so `.trash` is still the first folder.
    expect(resolvedKeySegments(".trash/.\u00AD./x")[0]).toBe(".trash");
    expect(resolvedKeySegments(".trash/\uFF0E\uFF0E/x")[0]).toBe(".trash");
  });
});

describe("resolvesUnder", () => {
  test.each([
    [".trash", ".trash"],
    [".trash/notes.txt", ".trash"],
    [".TRASH/notes.txt", ".trash"],
    [".tra\u017Fh/notes.txt", ".trash"],
    [".tra\u00ADsh/notes.txt", ".trash"],
    [".trash./notes.txt", ".trash"],
    [".ver\u017Fion\u017F/a", ".versions"],
    [".trash\\notes.txt", ".trash"],
    ["/.trash/notes.txt", ".trash"],
    ["a/../.trash/notes.txt", ".trash"],
    ["./.trash//notes.txt", ".trash"],
    [".versions/a/b", ".Versions"],
    ["files/.store/x", "files/.store"],
  ])("%s resolves under %s", (key, dir) => {
    expect(resolvesUnder(key, dir)).toBe(true);
  });

  test.each([
    [".trashcan/notes.txt", ".trash"],
    ["notes/.trash/x", ".trash"],
    ["files/x", "files/.store"],
    ["anything", ""],
    ["anything", "/./"],
  ])("%s does not resolve under %s", (key, dir) => {
    expect(resolvesUnder(key, dir)).toBe(false);
  });
});
