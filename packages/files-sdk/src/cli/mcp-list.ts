import type { Files, SearchMatch } from "../index.js";
import { FilesError } from "../internal/errors.js";
import { globPrefix } from "../internal/glob.js";
import {
  buildSearchMatcher,
  searchPatternProblem,
} from "../internal/search-matcher.js";
import { fileInfoToJson } from "./io.js";
import type { FileInfoJson } from "./io.js";

export interface McpListLimits {
  maxResults?: number;
  maxResultBytes?: number;
  maxScan?: number;
}

const emptyTruncated = JSON.stringify({ items: [], truncated: true });

export const resolveListLimits = (
  opts: McpListLimits
): Required<McpListLimits> => {
  const limits = {
    maxResults: opts.maxResults ?? 1000,
    maxResultBytes: opts.maxResultBytes ?? 1024 * 1024,
    maxScan: opts.maxScan ?? 10_000,
  };

  for (const [name, value] of Object.entries(limits)) {
    const minimum = name === "maxResultBytes" ? emptyTruncated.length : 1;

    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new FilesError(
        "Invalid",
        `${name} must be an integer of at least ${minimum}`
      );
    }
  }

  return limits;
};

interface Query {
  all?: boolean;
  cursor?: string;
  delimiter?: string;
  limit?: number;
  prefix?: string;
  pattern?: string;
  match?: SearchMatch;
  caseInsensitive?: boolean;
  maxResults?: number;
}

const resolveQuery = (query: Query) => {
  const {
    pattern,
    match = "glob",
    caseInsensitive = false,
    delimiter,
    all,
  } = query;

  if (all && delimiter !== undefined) {
    throw new FilesError(
      "Invalid",
      "`delimiter` lists one folder level and `all` walks the whole tree — pass one, not both"
    );
  }

  let { prefix } = query;
  let matches: ((key: string) => boolean) | undefined;

  if (pattern !== undefined) {
    const problem = searchPatternProblem(pattern, match, caseInsensitive, {
      maxLength: 256,
      maxWildcards: 4,
    });

    if (problem) {
      throw new FilesError("Invalid", problem);
    }

    matches = buildSearchMatcher(pattern, match, caseInsensitive);

    if (match === "glob" && !caseInsensitive) {
      prefix ??= globPrefix(pattern);
    }
  }

  return {
    prefix,
    matches,
    delimiter,
    singlePage: !all && !matches,
    pageSize: Math.min(query.limit ?? 1000, 1000),
  };
};

// Keep the JSON envelope and separators in the byte budget. Never advance
// the caller's cursor past an entry that didn't fit in the response.
export const listForMcp = async (
  files: Pick<Files, "list">,
  query: Query,
  limits: Required<McpListLimits>
): Promise<string> => {
  const { prefix, matches, delimiter, singlePage, pageSize } =
    resolveQuery(query);

  let { cursor } = query;

  const items: FileInfoJson[] = [];
  const truncated = () => JSON.stringify({ items, truncated: true });

  const maxResults = Math.min(
    query.maxResults ?? limits.maxResults,
    limits.maxResults
  );

  let remaining = limits.maxScan;
  let bytes = emptyTruncated.length;

  do {
    const limit = Math.min(
      pageSize,
      remaining,
      matches ? 1000 : maxResults - items.length
    );

    // oxlint-disable-next-line no-await-in-loop -- each page needs the previous cursor
    const page = await files.list({ cursor, delimiter, limit, prefix });

    for (const file of page.items) {
      if (remaining === 0 || items.length === maxResults) {
        return truncated();
      }

      remaining -= 1;

      if (matches && !matches(file.key)) {
        continue;
      }

      const item = fileInfoToJson(file);
      bytes += Buffer.byteLength(JSON.stringify(item)) + (items.length ? 1 : 0);

      if (bytes > limits.maxResultBytes) {
        return truncated();
      }

      items.push(item);
    }

    ({ cursor } = page);

    if (singlePage) {
      const { prefixes } = page;

      if (
        prefixes &&
        (prefixes.length > remaining ||
          prefixes.length + items.length > maxResults)
      ) {
        return truncated();
      }

      const text = JSON.stringify({ cursor, items, prefixes });

      return Buffer.byteLength(text) > limits.maxResultBytes
        ? truncated()
        : text;
    }

    // Empty pages with a continuation must also consume scan budget.
    if (page.items.length === 0) {
      remaining -= 1;
    }
  } while (cursor && remaining > 0 && items.length < maxResults);

  return cursor ? truncated() : JSON.stringify({ items });
};
