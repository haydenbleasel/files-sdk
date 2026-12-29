"use client";

import { cn } from "cn";
import type { FileInfo, SearchMatch } from "files-sdk";
import type { UseFilesResult } from "files-sdk/react";
import { FileIcon, Loader2Icon, SearchIcon } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface FileSearchProps {
  /** A `useFiles()` instance — matches are found through `search()`. */
  files: UseFilesResult;
  /** Limit the search to keys under this prefix. */
  prefix?: string;
  /** Match mode shown first. Default `"substring"`. */
  defaultMatch?: SearchMatch;
  /**
   * Cap on results collected per search. Default `100`. A search that reaches
   * it with keys left to check says there may be more matches.
   */
  maxResults?: number;
  /** Called when a result row is clicked. */
  onSelect?: (file: FileInfo) => void;
  className?: string;
}

const MATCH_MODES: SearchMatch[] = ["substring", "glob", "regex", "exact"];

const formatBytes = (bytes: number): string => {
  if (bytes === 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];

  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1
  );

  return `${(bytes / 1024 ** exponent).toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`;
};

/**
 * A search box for a `useFiles()` instance. Runs `search()` and lists the
 * matches, with a switchable match mode (substring, glob, regex, exact) and a
 * case-sensitivity toggle. One search runs at a time (submit is disabled while
 * it's in flight), a search that stopped before the last key says so, a failed
 * one — an invalid regex, a gateway error — is shown inline, and an in-flight
 * search is aborted on unmount.
 */
export const FileSearch = ({
  files,
  prefix,
  defaultMatch = "substring",
  maxResults = 100,
  onSelect,
  className,
}: FileSearchProps) => {
  const [query, setQuery] = useState("");
  const [match, setMatch] = useState<SearchMatch>(defaultMatch);
  const [caseInsensitive, setCaseInsensitive] = useState(true);
  const [results, setResults] = useState<FileInfo[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [searchError, setSearchError] = useState<string>();

  const filesRef = useRef(files);
  filesRef.current = files;
  // A per-search controller, aborted on unmount so an in-flight walk stops.
  const controllerRef = useRef<AbortController>(null);
  const caseId = useId();

  useEffect(
    () => () => {
      controllerRef.current?.abort();
    },
    []
  );

  const run = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();

      if (!query.trim()) {
        return;
      }

      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;

      setIsSearching(true);
      setHasSearched(true);
      setResults([]);
      setSearchError(undefined);

      try {
        const found: FileInfo[] = [];

        const matches = filesRef.current.search(query, {
          caseInsensitive,
          match,
          maxResults,
          prefix,
          signal: controller.signal,
        });

        // Stepped by hand because `for await` drops the generator's return
        // value, which says whether the search stopped early.
        let step = await matches.next();

        while (!step.done) {
          found.push(step.value);
          // eslint-disable-next-line no-await-in-loop -- one generator, read in order
          step = await matches.next();
        }

        if (!controller.signal.aborted) {
          setResults(found);
          setTruncated(step.value.truncated);
        }
      } catch (error) {
        // Keep the error local so it renders here whether or not the hook also
        // mirrors it to `files.error`; an invalid regex lands here too.
        if (!controller.signal.aborted) {
          setSearchError(
            error instanceof Error ? error.message : "Search failed."
          );
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsSearching(false);
        }
      }
    },
    [query, match, caseInsensitive, maxResults, prefix]
  );

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      <form className="flex flex-col gap-2" onSubmit={run}>
        <div className="flex gap-2">
          <Input
            aria-label="Search keys"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search keys…"
            value={query}
          />
          <Button disabled={isSearching || !query.trim()} type="submit">
            {isSearching ? (
              <Loader2Icon className="animate-spin" />
            ) : (
              <SearchIcon />
            )}
            Search
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {MATCH_MODES.map((mode) => (
            <Button
              aria-pressed={mode === match}
              key={mode}
              onClick={() => setMatch(mode)}
              size="xs"
              type="button"
              variant={mode === match ? "secondary" : "ghost"}
            >
              {mode}
            </Button>
          ))}
          <label
            className="text-muted-foreground ml-auto flex items-center gap-1.5 text-xs"
            htmlFor={caseId}
          >
            <input
              aria-label="Case-insensitive"
              checked={caseInsensitive}
              className="accent-primary size-3.5"
              id={caseId}
              onChange={(event) => setCaseInsensitive(event.target.checked)}
              type="checkbox"
            />
            Case-insensitive
          </label>
        </div>
      </form>

      {searchError && !isSearching && (
        <p className="text-destructive text-xs" role="alert">
          Search failed: {searchError}
        </p>
      )}

      {hasSearched && !isSearching && !searchError && (
        <p className="text-muted-foreground text-xs">
          {results.length} {results.length === 1 ? "match" : "matches"}
          {truncated && ". The search stopped early, so there may be more."}
        </p>
      )}

      <ul className="flex flex-col gap-1">
        {results.map((file) => (
          <li key={file.key}>
            <button
              className="border-border hover:bg-muted flex w-full items-center gap-3 rounded-lg border p-2 text-left transition-colors disabled:cursor-default disabled:hover:bg-transparent"
              disabled={!onSelect}
              onClick={() => onSelect?.(file)}
              type="button"
            >
              <span className="bg-muted text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded">
                <FileIcon className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">
                  {file.key}
                </span>
                <span className="text-muted-foreground block text-xs">
                  {formatBytes(file.size)} · {file.contentType || "unknown"}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
};
