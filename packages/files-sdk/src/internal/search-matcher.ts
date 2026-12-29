// The `files.search()` pattern compiler, shared with the gateway so a search
// under an authorize `keyPrefix` scope can match the caller-facing key rather
// than the prefixed storage key. Compiles once, up front, so the per-key cost
// during the walk is a single test/compare and an invalid regex throws before
// any provider call.

import type { SearchMatch } from "../index.js";
import { FilesError } from "./errors.js";
import { globMatcher, globSource } from "./glob.js";
import { isString } from "./is.js";
import { hasLookbehind, isSafeSearchRegex } from "./search-regex.js";

export const SEARCH_MATCHES: readonly SearchMatch[] = [
  "glob",
  "regex",
  "substring",
  "exact",
];

export const isSearchMatch = (value: string): value is SearchMatch =>
  SEARCH_MATCHES.some((match) => match === value);

/**
 * Bounds on an untrusted search pattern. Globs and regexes both run on a
 * backtracking engine, where each unbounded wildcard/quantifier multiplies the
 * worst-case work per key (`*a*a*a…*b` is polynomial in the key length), so the
 * gateway caps how many a pattern may carry before it compiles one.
 */
export interface SearchPatternLimits {
  /** Longest accepted pattern, in characters. */
  maxLength: number;
  /** Most unbounded wildcards/quantifiers (`*`, `**`, `+`, `{n,}`) allowed. */
  maxWildcards: number;
}

// A `{n,m}` range this wide backtracks like an unbounded quantifier.
const WIDE_RANGE = 16;

interface Quantifier {
  /** Fewest repetitions. */
  min: number;
  /** Upper bound on repetitions; `Infinity` for `*`, `+`, `{n,}`. */
  max: number;
  /** `true` when the quantifier backtracks like an unbounded one. */
  unbounded: boolean;
  /** Characters the quantifier (incl. a lazy `?`) occupies. */
  length: number;
}

const BRACE_QUANTIFIER = /^\{(?<min>\d+)(?<comma>,(?<max>\d*))?\}/u;

const readQuantifier = (source: string, at: number): Quantifier | undefined => {
  const ch = source[at];
  let quantifier: Quantifier | undefined;

  if (ch === "*" || ch === "+") {
    quantifier = {
      length: 1,
      max: Infinity,
      min: ch === "*" ? 0 : 1,
      unbounded: true,
    };
  } else if (ch === "?") {
    quantifier = { length: 1, max: 1, min: 0, unbounded: false };
  } else if (ch === "{") {
    const groups = BRACE_QUANTIFIER.exec(source.slice(at))?.groups;

    if (groups?.min !== undefined) {
      const min = Number(groups.min);
      let max = min;

      if (groups.comma !== undefined) {
        max = groups.max ? Number(groups.max) : Infinity;
      }

      quantifier = {
        length: groups.min.length + (groups.comma?.length ?? 0) + 2,
        max,
        min,
        unbounded: max - min > WIDE_RANGE,
      };
    }
  }

  if (quantifier && source[at + quantifier.length] === "?") {
    quantifier.length += 1;
  }

  return quantifier;
};

// Length of a group's opening syntax after `(`: `?:`, `?=`, `?!`, `?<=`,
// `?<!`, `?<name>`; 0 for a plain capturing group.
const groupPrefixLength = (source: string, at: number): number => {
  if (source[at] !== "?") {
    return 0;
  }

  const next = source[at + 1];

  if (next !== "<") {
    return 2;
  }

  const after = source[at + 2];

  if (after === "=" || after === "!") {
    return 3;
  }

  const close = source.indexOf(">", at);

  return close === -1 ? 2 : close - at + 1;
};

// `\u{61}` is one character, not a `u` repeated 61 times.
const CODE_POINT_ESCAPE = /^\\u\{[\da-f]+\}/iu;

// Characters the escape at `at` occupies.
const escapeLength = (source: string, at: number): number =>
  CODE_POINT_ESCAPE.exec(source.slice(at))?.[0].length ?? 2;

// Index just past the character class opening at `at` (`[` … `]`).
const skipClass = (source: string, at: number): number => {
  let i = at + 1;

  while (i < source.length && source[i] !== "]") {
    i += source[i] === "\\" ? 2 : 1;
  }

  return i + 1;
};

interface GroupTally {
  /** Largest count among the group's finished alternatives. */
  best: number;
  /** Count in the alternative being scanned. */
  current: number;
}

/**
 * Count the unbounded quantifiers in a regex `source` along its most expensive
 * alternative, or `Infinity` when one is nested inside another (`(a+)+`,
 * `(?:.*a){10}` — exponential, or a bounded repeat of an unbounded one). A
 * lexical scan, not a full parser: escapes and character classes are skipped,
 * and anything it can't read as a quantifier is treated as a plain atom.
 */
export const countUnboundedQuantifiers = (source: string): number => {
  const stack: GroupTally[] = [{ best: 0, current: 0 }];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    // SAFETY: the stack starts with the top-level tally and a `)` only pops a
    // group it pushed (an unmatched `)` is ignored below), so it is never empty.
    const top = stack.at(-1) as GroupTally;

    if (ch === "(") {
      stack.push({ best: 0, current: 0 });
      i += 1 + groupPrefixLength(source, i + 1);
      continue;
    }

    if (ch === "|") {
      top.best = Math.max(top.best, top.current);
      top.current = 0;
      i += 1;
      continue;
    }

    let atom = 0;

    if (ch === ")" && stack.length > 1) {
      stack.pop();
      atom = Math.max(top.best, top.current);
      i += 1;
    } else if (ch === "[") {
      i = skipClass(source, i);
    } else {
      i += ch === "\\" ? escapeLength(source, i) : 1;
    }

    // SAFETY: see above — after a pop the enclosing tally is still present.
    const parent = stack.at(-1) as GroupTally;
    const quantifier = readQuantifier(source, i);

    if (!quantifier) {
      parent.current += atom;
      continue;
    }

    i += quantifier.length;

    if (atom > 0 && (quantifier.unbounded || quantifier.max > 1)) {
      if (quantifier.unbounded) {
        return Infinity;
      }

      parent.current += atom * quantifier.max;
    } else {
      parent.current += atom + (quantifier.unbounded ? 1 : 0);
    }
  }

  // SAFETY: the top-level tally is never popped.
  const root = stack[0] as GroupTally;

  return Math.max(root.best, root.current);
};

/**
 * What part of a pattern adds to the ways an engine can try to match it, in
 * bits: every bit doubles them.
 */
interface Price {
  /** Choices the engine can come back to. `Infinity` for a refused group. */
  bits: number;
  /**
   * The dearest lookaround. The engine never goes back into one it has left,
   * so a repetition or the next lookaround adds to its work, but every way of
   * matching the rest runs it again.
   */
  look: number;
  /** `true` when it can match nothing. */
  empty: boolean;
  /** `true` when its length depends on a backreference. */
  backreference: boolean;
}

const CHARACTER: Price = {
  backreference: false,
  bits: 0,
  empty: false,
  look: 0,
};

const NOTHING: Price = { ...CHARACTER, empty: true };
const BACKREFERENCE: Price = { ...NOTHING, backreference: true };

const priceEscape = (ch = ""): Price => {
  if (/[1-9k]/u.test(ch)) {
    return BACKREFERENCE;
  }

  return ch === "b" || ch === "B" ? NOTHING : CHARACTER;
};

const priceRepeat = (price: Price, quantifier?: Quantifier): Price => {
  if (!quantifier) {
    return price;
  }

  const { max, min, unbounded } = quantifier;
  const empty = price.empty || min === 0;

  if (unbounded) {
    // Repeating anything but fixed text can split a key between repetitions
    // in exponentially many ways: `(?:.|..)+`, `(?:a?b?)+`.
    const refused = price.bits > 0 || price.empty || price.backreference;

    return { ...price, bits: refused ? Infinity : 0, empty };
  }

  return {
    ...price,
    bits: price.bits * Math.max(max, 1) + Math.log2(max - min + 1),
    empty,
  };
};

// The letter or digit a branch has to start with, if it's plain to see.
const openingLetter = (source: string, at: number): string | undefined => {
  const ch = source[at];

  // Spelled out because `/[a-z]/iu` also matches `ſ`, which `s` folds to.
  return ch && /[\dA-Za-z]/u.test(ch) && !readQuantifier(source, at + 1)
    ? ch.toLowerCase()
    : undefined;
};

/**
 * Price the alternatives from `start` to the `)` at `end` (or the end of the
 * pattern). Like {@link countUnboundedQuantifiers} this is a lexical scan, and
 * it errs towards refusing: alternatives cost nothing only if each is fixed
 * text opening with its own letter or digit, as in `(jpg|png)`.
 */
const priceChoices = (
  source: string,
  start: number
): Price & { end: number } => {
  const total = { ...CHARACTER };
  const letters: (string | undefined)[] = [openingLetter(source, start)];
  let branch = NOTHING;
  let i = start;

  const endBranch = (): void => {
    total.backreference ||= branch.backreference;
    total.bits = Math.max(total.bits, branch.bits);
    total.empty ||= branch.empty;
    total.look = Math.max(total.look, branch.look);
  };

  while (i < source.length && source[i] !== ")") {
    const ch = source[i];

    if (ch === "|") {
      endBranch();
      branch = NOTHING;
      i += 1;
      letters.push(openingLetter(source, i));
      continue;
    }

    let atom = ch === "^" || ch === "$" ? NOTHING : CHARACTER;

    if (ch === "(") {
      const body = i + 1 + groupPrefixLength(source, i + 1);
      const { end, ...inner } = priceChoices(source, body);

      if (/^\(\?<?[=!]/u.test(source.slice(i, body))) {
        const look = inner.bits + inner.look;
        atom = { ...inner, bits: 0, empty: true, look };
      } else {
        // Inline modifiers (`(?i:…)`) change what the letters below match.
        const plain = /^\((?:\?[:<]|$)/u.test(source.slice(i, body));
        atom = plain ? inner : { ...inner, bits: Infinity };
      }

      i = end + 1;
    } else if (ch === "\\") {
      atom = priceEscape(source[i + 1]);
      i += escapeLength(source, i);
    } else {
      i = ch === "[" ? skipClass(source, i) : i + 1;
    }

    const quantifier = readQuantifier(source, i);
    const item = priceRepeat(atom, quantifier);

    i += quantifier?.length ?? 0;
    branch = {
      backreference: branch.backreference || item.backreference,
      bits: branch.bits + item.bits,
      empty: branch.empty && item.empty,
      look: Math.max(branch.look, item.look),
    };
  }

  endBranch();

  const settled =
    total.bits === 0 &&
    !total.backreference &&
    !letters.includes(undefined) &&
    new Set(letters).size === letters.length;

  if (!settled) {
    total.bits += Math.log2(letters.length);
  }

  return { ...total, end: i };
};

// The `v` flag's nested classes and sets of strings, which the scans above
// would misread.
const isUnreadable = (pattern: string | RegExp): boolean =>
  !isString(pattern) &&
  pattern.flags.includes("v") &&
  /\[|\\p/iu.test(pattern.source);

// Finite choices get an allowance of their own: 16 two-way ones at the default
// limit, and more once an operator raises it.
const BITS_PER_WILDCARD = 4;
const MIN_CHOICE_BITS = 16;

// Every choice runs the wildcards after it again, so each wildcard in use takes
// this much off the allowance. That leaves 9 bits next to 4 wildcards, just
// enough for a glob like `a/**/b/**/c/**/*.{jpg,jpeg}`.
const BITS_USED_PER_WILDCARD = 1.75;

/**
 * Why a pattern of this text is too long, or `undefined` when it isn't. For a
 * regex, check it before compiling: a long one can take seconds to compile.
 */
export const searchPatternLengthProblem = (
  text: string,
  maxLength: number
): string | undefined =>
  text.length > maxLength
    ? `search pattern is too long (${text.length} > ${maxLength} characters)`
    : undefined;

/**
 * Why `pattern` exceeds `limits`, or `undefined` when it is within them.
 * Substring/exact patterns are only length-checked (they compile to a plain
 * `includes`/`===`); globs are measured on picomatch's compiled regex so `**`,
 * braces, and extglobs count exactly as they will run.
 */
export const searchPatternProblem = (
  pattern: string | RegExp,
  match: SearchMatch,
  caseInsensitive: boolean,
  limits: SearchPatternLimits
): string | undefined => {
  const text = isString(pattern) ? pattern : pattern.source;

  const tooLong = searchPatternLengthProblem(text, limits.maxLength);

  if (tooLong) {
    return tooLong;
  }

  if (isString(pattern) && (match === "substring" || match === "exact")) {
    return undefined;
  }

  const isGlob = isString(pattern) && match === "glob";
  const source = isGlob ? globSource(pattern, caseInsensitive) : text;
  // An unanchored regex is retried at every start offset — an implicit
  // leading `.*?`. picomatch always anchors, so only regexes pay this.
  const implicit = !isGlob && !source.startsWith("^") ? 1 : 0;
  const wildcards = countUnboundedQuantifiers(source) + implicit;

  if (wildcards === Infinity) {
    return "search pattern is too complex (nested repetition)";
  }

  if (wildcards > limits.maxWildcards) {
    return `search pattern is too complex (${wildcards} unbounded wildcards; at most ${limits.maxWildcards})`;
  }

  const { bits, look } = priceChoices(source, 0);

  if (bits + look === Infinity || isUnreadable(pattern)) {
    return "search pattern is too complex (it repeats a group that can match in more than one way, or uses unsupported syntax)";
  }

  if (
    bits + look >
    Math.max(limits.maxWildcards * BITS_PER_WILDCARD, MIN_CHOICE_BITS) -
      wildcards * BITS_USED_PER_WILDCARD
  ) {
    return "search pattern is too complex (too many optional or alternative parts)";
  }

  return undefined;
};

export const buildSearchMatcher = (
  pattern: string | RegExp,
  match: SearchMatch,
  caseInsensitive: boolean
): ((key: string) => boolean) => {
  if (isString(pattern) && (match === "substring" || match === "exact")) {
    const needle = caseInsensitive ? pattern.toLowerCase() : pattern;
    const contains = match === "substring";

    return (key) => {
      const hay = caseInsensitive ? key.toLowerCase() : key;

      return contains ? hay.includes(needle) : hay === needle;
    };
  }

  if (isString(pattern) && match === "glob") {
    return globMatcher(pattern, caseInsensitive);
  }

  // A RegExp instance, or a string compiled as a regex.
  let regexp: RegExp;

  if (pattern instanceof RegExp) {
    regexp = new RegExp(
      pattern.source,
      caseInsensitive && !pattern.flags.includes("i")
        ? `${pattern.flags}i`
        : pattern.flags
    );
  } else {
    try {
      regexp = new RegExp(pattern, caseInsensitive ? "iu" : "u");
    } catch (error) {
      throw new FilesError(
        "Invalid",
        `search pattern is not a valid regular expression: ${pattern}`,
        error
      );
    }
  }

  if (!isSafeSearchRegex(regexp)) {
    throw new FilesError(
      "Invalid",
      hasLookbehind(regexp.source)
        ? "search patterns can't use lookbehind ((?<=…) or (?<!…)); match the text itself, or filter the results"
        : "search pattern is too complex"
    );
  }

  return (key) => {
    regexp.lastIndex = 0;

    return regexp.test(key);
  };
};
