import { describe, expect, test } from "bun:test";

import { globSource } from "../src/internal/glob.js";
import {
  buildSearchMatcher,
  countUnboundedQuantifiers,
  isSearchMatch,
  searchPatternProblem,
} from "../src/internal/search-matcher.js";

const LIMITS = { maxLength: 256, maxWildcards: 4 };

describe("countUnboundedQuantifiers", () => {
  test("counts *, +, {n,} and wide {n,m} ranges", () => {
    expect(countUnboundedQuantifiers("a*b+c{2,}")).toBe(3);
    expect(countUnboundedQuantifiers("a{1,100}")).toBe(1);
    // Narrow ranges, `?`, and fixed counts don't backtrack like `*`.
    expect(countUnboundedQuantifiers("a{1,2}b?c{4}")).toBe(0);
    // Lazy quantifiers count the same as greedy ones.
    expect(countUnboundedQuantifiers("a*?b+?")).toBe(2);
  });

  test("skips escapes and character classes", () => {
    expect(countUnboundedQuantifiers("\\*\\+[*+]")).toBe(0);
    expect(countUnboundedQuantifiers("[\\]*]x")).toBe(0);
    expect(countUnboundedQuantifiers("[a-z]*")).toBe(1);
  });

  test("reads a code point escape as one character", () => {
    expect(countUnboundedQuantifiers("^\\u{61}+\\u{62}*$")).toBe(2);
    expect(countUnboundedQuantifiers("^(\\u{61}+)+$")).toBe(Infinity);
    expect(countUnboundedQuantifiers("^(?:\\u{61}+){2,9}$")).toBe(9);
  });

  test("takes the costliest alternative, not the sum", () => {
    expect(countUnboundedQuantifiers("(?:a*|b*c*|d)")).toBe(2);
    expect(countUnboundedQuantifiers("a*|b*|c*")).toBe(1);
  });

  test("reads every group opener", () => {
    expect(
      countUnboundedQuantifiers("(?<name>a*)(?<=b+)(?<!c*)(?=d*)(?!e*)")
    ).toBe(5);
    // An unterminated named group falls back to a plain two-char opener.
    expect(countUnboundedQuantifiers("(?<abc")).toBe(0);
  });

  test("multiplies a bounded repeat of a group with wildcards", () => {
    expect(countUnboundedQuantifiers("(.*a){3}")).toBe(3);
    expect(countUnboundedQuantifiers("(.*a)?")).toBe(1);
    expect(countUnboundedQuantifiers("(ab)+")).toBe(1);
  });

  test("nested repetition is infinitely expensive", () => {
    expect(countUnboundedQuantifiers("(a+)+")).toBe(Infinity);
    expect(countUnboundedQuantifiers("(?:a*b){2,}")).toBe(Infinity);
  });

  test("tolerates an unmatched close paren", () => {
    expect(countUnboundedQuantifiers("a*)b*")).toBe(2);
  });
});

const REPEATS_A_CHOICE = "repeats a group that can match in more than one way";
const TOO_MANY_CHOICES = "too many optional or alternative parts";

const regexProblem = (pattern: string | RegExp) =>
  searchPatternProblem(pattern, "regex", false, LIMITS);

const globProblem = (pattern: string) =>
  searchPatternProblem(pattern, "glob", false, LIMITS);

// The `v` flag has no literal under the ES2023 target.
const setsRegex = (source: string) => new RegExp(source, "v");

// Keys that make an engine try every way through a repeated group.
const HARD_KEYS = ["a", "ab", "jpg", "1", "/", "a1/"].map(
  (unit) => `${unit.repeat(200).slice(0, 199)}!`
);

const expectFast = (pattern: string, match: "glob" | "regex") => {
  const matches = buildSearchMatcher(pattern, match, false);
  const start = performance.now();

  for (const key of HARD_KEYS) {
    matches(key);
  }

  // Takes a few ms at most; exponential backtracking would take years.
  expect([pattern, performance.now() - start < 1000]).toEqual([pattern, true]);
};

describe("searchPatternProblem — choices", () => {
  test("accepts everyday regexes, and they run fast", () => {
    for (const pattern of [
      "(jpg|png)",
      "^(jpg|png)+$",
      "^(?:foo|Bar|7z)+$",
      "\\.(jpg|jpeg|png)$",
      "https?://(www\\.)?a\\.jpe?g$",
      "\\d{4}-\\d{2}",
      "^\\d{4}-\\d{1,2}-\\d{1,2}T\\d{1,2}$",
      "^\\d{1,3}(?:\\.\\d\\d){3}$",
      "^[a-z]{2,16}-[a-z]{2,16}\\.pdf$",
      "^(?!tmp/)(?:\\d-){1,40}\\b",
      "(?<first>\\w)\\k<first>\\1",
      "\\(?1\\)?",
      "^a{0}b$",
    ]) {
      expect([pattern, regexProblem(pattern)]).toEqual([pattern, undefined]);
      expectFast(pattern, "regex");
    }

    expect(regexProblem(setsRegex(String.raw`^a+\.png$`))).toBeUndefined();
  });

  test("accepts everyday globs, and they run fast", () => {
    for (const glob of [
      "**/*.{jpg,png}",
      "**/*.{jpg,jpeg,png,webp}",
      "a/*/b-?.txt",
      "a/**/b/**/*.{jpg,jpeg}",
      "a/**/b/**/c/**/*.{jpg,jpeg}",
      "[0-9]*",
      "@(a|b)",
      "@(a|ab).txt",
      "+(jpg|png)",
      "*(a|b)",
      "?(a)b",
      "!(a|b).txt",
      "!(*.png)",
      "**/!(node_modules)/**",
      "**/{a,b}/**/*.@(jpg|jpeg|png)",
    ]) {
      expect([glob, globProblem(glob)]).toEqual([glob, undefined]);
      expectFast(glob, "glob");
    }
  });

  test("rejects a repeated group that holds a choice", () => {
    for (const pattern of [
      "^(?:.|..)+!$",
      "(?:a|a)*x",
      "^(?:B|b)+!",
      "^(?:a?b?)+!$",
      "^(?:a{0}b|b)+!$",
      "^(?:a|b|ab)+$",
      "^(?:.|..){1,100}!",
      "^(?:.{1,2})+!",
      "^(?:a?){20,}!",
      "^(?:\\w|\\d)+!",
      "^(?:(a)\\1|a)+$",
      "^(a)(?:\\1)+$",
      "^(?<x>a)(?:b\\k<x>)+$",
      "^(?:\\b)+a",
      "^(?:a|(?!x).)+$",
      "^((a|ab)c)+$",
      // The repetition counts inside a lookaround, too.
      "(?=(?:.|..)+!)",
      "^(?<!(?:.|..)+)a",
      // Inline modifiers change what the opening letters match.
      "^(?-i:b|b)+!",
      "^(?i:a)$",
      // Harmless, but the rule errs towards refusing.
      "^(jpg|jpeg)+$",
    ]) {
      expect([pattern, regexProblem(pattern)]).toEqual([
        pattern,
        expect.stringContaining(REPEATS_A_CHOICE),
      ]);
    }

    expect(globProblem("+(ab|abab)")).toContain(REPEATS_A_CHOICE);
    expect(globProblem("*(a|a?)")).toContain(REPEATS_A_CHOICE);
    expect(regexProblem(/^(?:āb|Āc)+!/iu)).toContain(REPEATS_A_CHOICE);
    expect(regexProblem(/^(?:s|ſ)+!/iu)).toContain(REPEATS_A_CHOICE);
    expect(regexProblem(setsRegex("^(?:[[a]]|a)+!"))).toContain("unsupported");
    expect(regexProblem(setsRegex(String.raw`^[\q{a|aa}]+!`))).toContain(
      "unsupported"
    );
  });

  test("rejects long runs of finite choices", () => {
    for (const pattern of [
      `^${".?".repeat(20)}!`,
      `^${"(?:.|..)".repeat(20)}!`,
      `^${".{0,16}".repeat(6)}!`,
      "^(?:.|..){20}!",
      "(?:.{0,16}){8}!",
      `(?=${"a?".repeat(20)}!)`,
      // Every choice runs the wildcards again.
      `^.*.*.*.*${"(?:.|..)".repeat(10)}!$`,
      // Every way through the first part runs the lookahead again.
      "^(?:.?){10}(?=(?:.?){10}!)",
    ]) {
      expect([pattern, regexProblem(pattern)]).toEqual([
        pattern,
        expect.stringContaining(TOO_MANY_CHOICES),
      ]);
    }

    expect(globProblem("{a,aa}".repeat(20))).toContain(TOO_MANY_CHOICES);
    expect(globProblem("?(a)".repeat(20))).toContain(TOO_MANY_CHOICES);
    expect(
      searchPatternProblem(`^${".?".repeat(20)}`, "regex", false, {
        maxLength: 256,
        maxWildcards: 8,
      })
    ).toBeUndefined();
  });

  test("a developer's own pattern keeps the looser rules", () => {
    expect(buildSearchMatcher("^(jpg|jpeg)+$", "regex", false)("jpgjpeg")).toBe(
      true
    );
  });
});

describe("searchPatternProblem", () => {
  test("accepts everyday globs and regexes", () => {
    for (const glob of [
      "*.png",
      "uploads/**/*.pdf",
      "img/{a,b}.png",
      "**/*.{png,jpg,gif,webp}",
      "report.pdf",
    ]) {
      expect(searchPatternProblem(glob, "glob", false, LIMITS)).toBeUndefined();
    }

    expect(
      searchPatternProblem(/^users\/\d+\/.*\.png$/u, "glob", false, LIMITS)
    ).toBeUndefined();
    expect(
      searchPatternProblem("\\.png$", "regex", false, LIMITS)
    ).toBeUndefined();
  });

  test("rejects wildcard-heavy globs, flat regex chains and nesting", () => {
    expect(
      searchPatternProblem(`${"*a".repeat(10)}*b`, "glob", true, LIMITS)
    ).toContain("11 unbounded wildcards");
    expect(
      searchPatternProblem(".*a.*a.*a.*b", "regex", false, LIMITS)
    ).toContain("too complex");
    expect(searchPatternProblem("*(a*)", "glob", false, LIMITS)).toContain(
      "nested repetition"
    );
  });

  test("an unanchored regex pays one implicit wildcard", () => {
    const tight = { maxLength: 256, maxWildcards: 1 };
    expect(searchPatternProblem("^a.*", "regex", false, tight)).toBeUndefined();
    expect(searchPatternProblem("a.*", "regex", false, tight)).toContain(
      "2 unbounded wildcards"
    );
  });

  test("substring/exact are only length-checked", () => {
    expect(
      searchPatternProblem("*".repeat(50), "substring", false, LIMITS)
    ).toBeUndefined();
    expect(
      searchPatternProblem("x".repeat(300), "exact", false, LIMITS)
    ).toContain("too long");
  });
});

test("isSearchMatch narrows the match modes", () => {
  expect(isSearchMatch("regex")).toBe(true);
  expect(isSearchMatch("fuzzy")).toBe(false);
});

describe("globSource", () => {
  test("is the anchored regex picomatch runs", () => {
    const source = globSource("*.png", false);
    expect(source.startsWith("^")).toBe(true);
    expect(new RegExp(source, "u").test("a.png")).toBe(true);
  });
});
