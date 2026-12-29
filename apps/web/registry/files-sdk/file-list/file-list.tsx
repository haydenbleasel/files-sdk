"use client";

import { cn } from "cn";
import type { FileInfo } from "files-sdk";
import type { UseFilesResult } from "files-sdk/react";
import {
  DownloadIcon,
  FileIcon,
  Loader2Icon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";

export interface FileListProps {
  /** A `useFiles()` instance — lists, downloads and deletes through it. */
  files: UseFilesResult;
  /** Only show keys under this prefix (folder), e.g. `"docs/"`. */
  prefix?: string;
  /**
   * Gateway endpoint for the image-thumbnail fallback (its download proxy),
   * used when the adapter can't mint a signed URL. Default `"/api/files"`.
   */
  endpoint?: string;
  /** Hide the delete action. */
  readOnly?: boolean;
  /** Called when a file row is clicked. Rows are inert without it. */
  onSelect?: (file: FileInfo) => void;
  /** Called after a successful delete. */
  onChanged?: () => void;
  className?: string;
}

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

/** `"3 files"`, or `"1000+ files"` while there are more pages to load. */
const countLabel = (count: number, hasMore: boolean): string =>
  `${count}${hasMore ? "+" : ""} ${count === 1 && !hasMore ? "file" : "files"}`;

// Stored types that say nothing about the content, e.g. an upload nobody set a
// type on. A file stored with one gets a thumbnail if its extension is an image.
const GENERIC_TYPES = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
]);

// Raster formats, which browsers sniff and render in an <img> whatever type
// they're served as. SVG is left out: it only renders as `image/svg+xml`.
const IMAGE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "gif",
  "jpeg",
  "jpg",
  "png",
  "webp",
]);

const isImageFile = (file: FileInfo): boolean => {
  const type = file.contentType.replace(/;.*/su, "").trim().toLowerCase();

  if (!GENERIC_TYPES.has(type)) {
    return type.startsWith("image/");
  }

  const name = file.key.slice(file.key.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");

  return dot > 0 && IMAGE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
};

const Thumbnail = ({
  canSign,
  endpoint,
  file,
  filesRef,
}: {
  canSign: boolean | undefined;
  endpoint: string;
  file: FileInfo;
  filesRef: { current: UseFilesResult };
}) => {
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  const isImage = isImageFile(file);

  useEffect(() => {
    if (!isImage || canSign === undefined) {
      return;
    }

    // Prefer a signed/direct URL when the adapter can mint one — some dev
    // servers (e.g. TanStack Start's nitro dev middleware) treat any
    // `Sec-Fetch-Dest: image` request to a catch-all route as a static asset
    // and 404 it before the gateway runs, so an <img> pointed at the download
    // proxy never loads there. Fall back to the proxy, which works on every
    // adapter — even ones that can't sign.
    const proxy = `${endpoint}${endpoint.includes("?") ? "&" : "?"}op=download&key=${encodeURIComponent(file.key)}`;

    if (!canSign) {
      setSrc(proxy);

      return;
    }

    let cancelled = false;

    const resolve = async () => {
      let next = proxy;

      try {
        next = await filesRef.current.url(file.key);
      } catch {
        next = proxy;
      }

      if (!cancelled) {
        setSrc(next);
      }
    };

    void resolve();

    return () => {
      cancelled = true;
    };
  }, [canSign, endpoint, file.key, filesRef, isImage]);

  // A plain <img> (not next/image) keeps the component portable to any React
  // app. A load failure degrades to the generic icon instead of the browser's
  // broken-image glyph.
  if (isImage && src && !failed) {
    return (
      // eslint-disable-next-line nextjs/no-img-element
      <img
        alt={file.key}
        className="size-10 shrink-0 rounded object-cover"
        onError={() => setFailed(true)}
        src={src}
      />
    );
  }

  return (
    <span className="bg-muted text-muted-foreground flex size-10 shrink-0 items-center justify-center rounded">
      <FileIcon className="size-4" />
    </span>
  );
};

/**
 * List of stored files for a `useFiles()` instance — thumbnails, size and type,
 * with download and delete actions. It lists on mount, on Refresh, and drops a
 * row after its own delete; changes made elsewhere show up on the next
 * refresh. Each listing is one page, with a "load more" for the next, and a
 * failed one is shown, not mistaken for an empty list. Downloads and deletes go
 * through the same instance, and a failed one is shown above the list.
 */
export const FileList = ({
  files,
  prefix,
  endpoint = "/api/files",
  readOnly = false,
  onSelect,
  onChanged,
  className,
}: FileListProps) => {
  const [items, setItems] = useState<FileInfo[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [isLoading, setIsLoading] = useState(true);
  const [canSign, setCanSign] = useState<boolean>();
  const [listError, setListError] = useState<string>();
  const [actionError, setActionError] = useState<string>();

  // Read `files` through a ref so the fetch effect depends only on `prefix`.
  // The hook returns a fresh object whenever its ambient store changes (e.g. on
  // a failed call), so depending on `files` directly would re-run the effect on
  // every such change — an infinite loop the moment a `list` errors.
  const filesRef = useRef(files);
  filesRef.current = files;

  // Every load takes a ticket; only the newest may apply its result, so a slow
  // response for a prefix you've already changed can't overwrite the current
  // one. Same pattern as `file-browser`.
  const requestRef = useRef(0);
  // The cursor of the page that failed to load, so "Try again" asks for that
  // page and not the first one.
  const failedRef = useRef<string | undefined>(undefined);

  // Keyboard focus falls back to the page when the button that has it goes away
  // (the last page takes "Load more" with it, a row leaves with its own
  // buttons). The next row or message to appear picks it up from there.
  const pressedRef = useRef(false);

  const takeFocus = useCallback((node: HTMLElement | null) => {
    if (node && pressedRef.current) {
      pressedRef.current = false;

      if (document.activeElement === document.body) {
        node.focus();
      }
    }
  }, []);

  const load = useCallback(
    async (next?: string, button?: HTMLElement) => {
      requestRef.current += 1;
      const request = requestRef.current;
      pressedRef.current =
        button !== undefined && document.activeElement === button;
      setIsLoading(true);
      setListError(undefined);

      try {
        const result = await filesRef.current.list({
          cursor: next,
          prefix: prefix || undefined,
        });

        if (request === requestRef.current) {
          setItems((prev) =>
            next ? [...prev, ...result.items] : result.items
          );
          setCursor(result.cursor);
        }
      } catch (error) {
        // Leave the current items in place. Crucially, don't re-fetch on
        // failure.
        if (request === requestRef.current) {
          failedRef.current = next;
          setListError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (request === requestRef.current) {
          setIsLoading(false);
        }
      }
    },
    [prefix]
  );

  // A new prefix starts from a clean slate: the previous prefix's files must
  // not be listed under this one while it loads, or if its load fails.
  useEffect(() => {
    setItems([]);
    setCursor(undefined);
    void load();
  }, [load]);

  // Resolved once per mount: whether thumbnails can use signed/direct URLs.
  useEffect(() => {
    let cancelled = false;

    const resolve = async () => {
      try {
        const caps = await filesRef.current.capabilities();

        if (!cancelled) {
          setCanSign(caps.signedUrl.supported);
        }
      } catch {
        // Treat an unreachable/denied capabilities op as "can't sign".
        if (!cancelled) {
          setCanSign(false);
        }
      }
    };

    void resolve();

    return () => {
      cancelled = true;
    };
  }, []);

  // `useFiles` re-throws after mirroring to `files.error`, so each action
  // catches its own failure and shows it here instead of leaving an unhandled
  // rejection behind.
  const remove = useCallback(
    async (key: string, row: Element | null) => {
      setActionError(undefined);

      try {
        await filesRef.current.delete(key);
      } catch (error) {
        setActionError(
          `Couldn't delete ${key}: ${error instanceof Error ? error.message : String(error)}`
        );

        return;
      }

      if (row?.contains(document.activeElement)) {
        const neighbor = row.nextElementSibling ?? row.previousElementSibling;

        if (neighbor instanceof HTMLElement) {
          neighbor.focus();
        } else {
          pressedRef.current = true;
        }
      }

      // Outside the `try`, so a callback that throws doesn't read as a failed
      // delete.
      setItems((prev) => prev.filter((item) => item.key !== key));
      onChanged?.();
    },
    [onChanged]
  );

  const download = useCallback(async (file: FileInfo) => {
    setActionError(undefined);

    try {
      const downloaded = await filesRef.current.download(file.key);
      const blob = await downloaded.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.download = file.key.split("/").pop() ?? file.key;
      anchor.href = url;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      setActionError(
        `Couldn't download ${file.key}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }, []);

  const refreshButton = (
    <Button
      onClick={(event) => {
        void load(undefined, event.currentTarget);
      }}
      size="icon-sm"
      type="button"
      variant="ghost"
    >
      <RefreshCwIcon className={cn(isLoading && "animate-spin")} />
      <span className="sr-only">Refresh</span>
    </Button>
  );

  const loadError = listError && !isLoading && (
    <div
      className="text-destructive flex flex-col items-center gap-2 p-6 text-center text-sm"
      ref={takeFocus}
      role="alert"
      tabIndex={-1}
    >
      <span>Couldn't list the files: {listError}</span>
      <Button
        onClick={(event) => {
          void load(failedRef.current, event.currentTarget);
        }}
        size="sm"
        type="button"
        variant="outline"
      >
        Try again
      </Button>
    </div>
  );

  // With pages left, no rows only means the loaded ones are gone (deleted, or
  // hidden by a plugin), so the list and its "Load more" stay.
  const isEmpty = !(items.length || cursor);

  if (isLoading && isEmpty) {
    return (
      <div
        className={cn(
          "text-muted-foreground flex items-center justify-center gap-2 p-8 text-sm",
          className
        )}
      >
        <Loader2Icon className="size-4 animate-spin" /> Loading…
      </div>
    );
  }

  if (isEmpty && loadError) {
    return <div className={className}>{loadError}</div>;
  }

  if (isEmpty) {
    return (
      <div
        className={cn(
          "text-muted-foreground flex flex-col items-center gap-1 p-8 text-center text-sm",
          className
        )}
        ref={takeFocus}
        tabIndex={-1}
      >
        <FileIcon className="size-6" />
        Nothing here yet.
        {refreshButton}
      </div>
    );
  }

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <div className="flex items-center justify-between">
        <p className="text-muted-foreground text-xs">
          {countLabel(items.length, Boolean(cursor))}
        </p>
        {refreshButton}
      </div>
      {actionError && (
        <p className="text-destructive text-xs" role="alert">
          {actionError}
        </p>
      )}
      <ul className="flex flex-col gap-2">
        {items.map((item) => (
          <li
            className="border-border flex items-center gap-3 rounded-lg border p-2"
            key={item.key}
            ref={takeFocus}
            tabIndex={-1}
          >
            <button
              className="hover:bg-muted -m-1 flex min-w-0 flex-1 items-center gap-3 rounded-md p-1 text-left transition-colors disabled:cursor-default disabled:hover:bg-transparent"
              disabled={!onSelect}
              onClick={() => onSelect?.(item)}
              type="button"
            >
              <Thumbnail
                canSign={canSign}
                endpoint={endpoint}
                file={item}
                filesRef={filesRef}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">
                  {item.key}
                </span>
                <span className="text-muted-foreground block text-xs">
                  {formatBytes(item.size)} · {item.contentType || "unknown"}
                </span>
              </span>
            </button>
            <Button
              onClick={() => {
                void download(item);
              }}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <DownloadIcon />
              <span className="sr-only">Download {item.key}</span>
            </Button>
            {!readOnly && (
              <Button
                onClick={(event) => {
                  void remove(item.key, event.currentTarget.closest("li"));
                }}
                size="icon-sm"
                type="button"
                variant="destructive"
              >
                <Trash2Icon />
                <span className="sr-only">Delete {item.key}</span>
              </Button>
            )}
          </li>
        ))}
      </ul>
      {loadError}
      {cursor && !loadError && (
        <Button
          aria-disabled={isLoading || undefined}
          className={cn(isLoading && "cursor-not-allowed opacity-50")}
          onClick={(event) => {
            if (!isLoading) {
              void load(cursor, event.currentTarget);
            }
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          {isLoading && <Loader2Icon className="animate-spin" />}
          Load more
        </Button>
      )}
    </div>
  );
};
