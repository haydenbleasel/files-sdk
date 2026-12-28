import { describe, expect, test } from "bun:test";

import { foldName } from "../src/internal/fold-name.js";

describe("foldName", () => {
  // Each pair is one file on the backend named, measured by creating the first
  // name there and opening the second.
  test.each([
    ["ASCII case (every one of them)", ".trash", ".TRASH"],
    ["a long s (APFS, ext4 casefold)", ".trash", ".tra\u017Fh"],
    ["a Kelvin sign (APFS, ext4 casefold, exFAT)", "k", "\u212A"],
    ["a sharp s (APFS, ext4 casefold)", "ss", "\u00DF"],
    ["a capital sharp s (APFS, ext4 casefold)", "ss", "\u1E9E"],
    ["a ligature (APFS, ext4 casefold)", "st", "\uFB06"],
    ["a composed accent (APFS, HFS+, ext4 casefold)", "e\u0301", "\u00C9"],
    ["a soft hyphen (ext4 casefold)", ".trash", ".tra\u00ADsh"],
    ["a zero-width joiner (HFS+, ext4 casefold)", ".trash", ".tra\u200Dsh"],
    ["a byte order mark (HFS+, ext4 casefold)", ".trash", "\uFEFF.trash"],
    ["the stand-in for a dot (exFAT on macOS)", ".trash", "\uF029trash"],
  ])("sees through %s", (_label, name, alias) => {
    expect(foldName(alias)).toBe(foldName(name));
  });

  test("sees through trailing dots and spaces, and full-width forms", () => {
    expect(foldName("a.txt. .")).toBe("a.txt");
    expect(foldName("a.txt.\u200B")).toBe("a.txt");
    expect(foldName("\uFF0Etrash")).toBe(".trash");
  });

  test("keeps different names apart", () => {
    const names = [
      "a",
      "b",
      "a.txt",
      "a txt",
      "atxt",
      "\u00E9",
      "e",
      "...",
      "",
    ];

    expect(new Set(names.map(foldName)).size).toBe(names.length);
  });
});
