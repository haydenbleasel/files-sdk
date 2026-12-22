import safeRegex from "safe-regex2";

const SEARCH_REGEX_REPETITION_LIMIT = 25;

/**
 * Whether a refused pattern contains a lookbehind. The safety checker can't
 * parse one and so refuses it whatever its cost; callers say so rather than
 * calling a harmless pattern too complex. Only consulted after a refusal, so
 * an escaped `\\(?<=` can't turn a safe pattern away.
 */
export const hasLookbehind = (source: string): boolean =>
  /\(\?<[=!]/u.test(source);

export const isSafeSearchRegex = (pattern: string | RegExp): boolean =>
  safeRegex(pattern, { limit: SEARCH_REGEX_REPETITION_LIMIT });
