"use client";

import { cn } from "cn";
import type { FileVersion, UseFilesResult } from "files-sdk/react";
import { HistoryIcon, Loader2Icon, RotateCcwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";

export interface VersionHistoryProps {
  /** A `useFiles()` instance backed by a gateway with the `versioning()` plugin. */
  files: UseFilesResult;
  /** The key whose history to show. */
  fileKey: string;
  /** Called after a successful restore. */
  onRestored?: (file: { key: string }) => void;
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

/**
 * A version timeline for one key, backed by the `versioning()` plugin. Lists the
 * saved snapshots of earlier contents (newest first — the current file itself
 * isn't one of them) and restores any of them through the same `useFiles()`
 * instance. Restoring snapshots the current bytes first, so it's itself
 * reversible. A failed load or restore is shown, not mistaken for a key without
 * versions.
 */
export const VersionHistory = ({
  files,
  fileKey,
  onRestored,
  className,
}: VersionHistoryProps) => {
  const [versions, setVersions] = useState<FileVersion[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [restoring, setRestoring] = useState<string>();
  const [listError, setListError] = useState<string>();
  const [restoreError, setRestoreError] = useState<string>();

  const filesRef = useRef(files);
  filesRef.current = files;

  // Every load takes a ticket; only the newest may apply its result, so a slow
  // response for a key you've already switched away from can't land under the
  // new one.
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    requestRef.current += 1;
    const request = requestRef.current;
    setIsLoading(true);
    setListError(undefined);

    try {
      const next = await filesRef.current.versions(fileKey);

      if (request === requestRef.current) {
        setVersions(next);
      }
    } catch (error) {
      if (request === requestRef.current) {
        setListError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (request === requestRef.current) {
        setIsLoading(false);
      }
    }
  }, [fileKey]);

  // A restore can settle after `fileKey` has changed, so it reloads through
  // this ref: the versions of the key on screen, not of the one it restored.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // A new key starts from a clean slate: the previous key's versions must
  // never be listed (or restorable) under this one, even if its load fails.
  useEffect(() => {
    setVersions([]);
    setRestoreError(undefined);
    void refresh();
  }, [refresh]);

  const restore = useCallback(
    async (versionId: string) => {
      setRestoring(versionId);
      setRestoreError(undefined);

      let file: { key: string };

      try {
        file = await filesRef.current.restoreVersion(fileKey, versionId);
        await refreshRef.current();
      } catch (error) {
        setRestoreError(
          `Couldn't restore ${fileKey}: ${error instanceof Error ? error.message : String(error)}`
        );

        return;
      } finally {
        setRestoring(undefined);
      }

      // Outside the `try`, so a callback that throws doesn't read as a failed
      // restore.
      onRestored?.(file);
    },
    [fileKey, onRestored]
  );

  if (isLoading && !versions.length) {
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

  const loadError = listError && !isLoading && (
    <div
      className="text-destructive flex flex-col items-center gap-2 p-6 text-center text-sm"
      role="alert"
    >
      <span>Couldn't list the versions: {listError}</span>
      <Button
        onClick={() => {
          void refresh();
        }}
        size="sm"
        type="button"
        variant="outline"
      >
        Try again
      </Button>
    </div>
  );

  if (!versions.length && loadError) {
    return <div className={className}>{loadError}</div>;
  }

  if (!versions.length) {
    return (
      <div
        className={cn(
          "text-muted-foreground flex flex-col items-center gap-1 p-8 text-center text-sm",
          className
        )}
      >
        <HistoryIcon className="size-6" />
        No version history yet.
      </div>
    );
  }

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <p className="text-muted-foreground text-xs">
        Earlier versions of {fileKey}, newest first. The current file isn't
        listed; restoring a version saves it as a version first.
      </p>
      {restoreError && (
        <p className="text-destructive text-xs" role="alert">
          {restoreError}
        </p>
      )}
      <ol className="flex flex-col gap-2">
        {versions.map((version, index) => (
          <li
            className="border-border flex items-center gap-3 rounded-lg border p-2"
            key={version.versionId}
          >
            <span className="bg-muted text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded">
              <HistoryIcon className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">
                {new Date(version.lastModified).toLocaleString()}
                {index === 0 && (
                  <span className="text-muted-foreground ml-2 text-xs">
                    previous version
                  </span>
                )}
              </p>
              <p className="text-muted-foreground text-xs">
                {formatBytes(version.size)}
                {version.etag ? ` · ${version.etag.slice(0, 12)}` : ""}
              </p>
            </div>
            <Button
              disabled={restoring !== undefined}
              onClick={() => {
                void restore(version.versionId);
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              {restoring === version.versionId ? (
                <Loader2Icon className="animate-spin" />
              ) : (
                <RotateCcwIcon />
              )}
              Restore
            </Button>
          </li>
        ))}
      </ol>
      {loadError}
    </div>
  );
};
