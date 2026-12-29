"use client";

import { cn } from "cn";
import type { TrashedFile, UseFilesResult } from "files-sdk/react";
import {
  Loader2Icon,
  RotateCcwIcon,
  Trash2Icon,
  TrashIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface TrashBinProps {
  /** A `useFiles()` instance backed by a gateway with the `softDelete()` plugin. */
  files: UseFilesResult;
  /** Called after a successful restore or purge. */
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

/**
 * A recycle bin backed by the `softDelete()` plugin. Lists trashed objects and
 * restores or permanently purges them through the same `useFiles()` instance.
 * Purges (single + "empty trash") confirm first, since they're the only way the
 * bytes actually leave storage. A failed listing is shown, not mistaken for an
 * empty trash, and so is a failed restore or purge.
 */
export const TrashBin = ({ files, onChanged, className }: TrashBinProps) => {
  const [trashed, setTrashed] = useState<TrashedFile[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [busy, setBusy] = useState<string>();
  const [isOpen, setIsOpen] = useState(false);
  // What the dialog purges: the key, or `undefined` for the whole trash. Kept
  // when it closes, so its text doesn't change while it animates out.
  const [pending, setPending] = useState<string>();
  const [purgeError, setPurgeError] = useState<string>();
  const [listError, setListError] = useState<string>();
  // Shown above the list: a failed restore, or a purge that failed after its
  // dialog was dismissed.
  const [actionError, setActionError] = useState<string>();

  // Each opened or dismissed dialog takes a ticket, so a purge can tell whether
  // its own is still on screen when it settles.
  const dialogRef = useRef(0);

  const filesRef = useRef(files);
  filesRef.current = files;

  // Every load takes a ticket; only the newest may apply its result, so the
  // failure of one a remount aborted can't land over the one that replaced it.
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    requestRef.current += 1;
    const request = requestRef.current;
    setIsLoading(true);
    setListError(undefined);

    try {
      const next = await filesRef.current.trashed();

      if (request === requestRef.current) {
        setTrashed(next);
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
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const restore = useCallback(
    async (key: string) => {
      setBusy(key);
      setActionError(undefined);

      try {
        await filesRef.current.restoreTrashed(key);
        await refresh();
      } catch (error) {
        setActionError(
          `Couldn't restore ${key}: ${error instanceof Error ? error.message : String(error)}`
        );

        return;
      } finally {
        setBusy(undefined);
      }

      // Outside the `try`, so a callback that throws doesn't read as a failed
      // restore.
      onChanged?.();
    },
    [refresh, onChanged]
  );

  const close = useCallback(() => {
    dialogRef.current += 1;
    setIsOpen(false);
  }, []);

  const purge = useCallback(async () => {
    // The buttons still work while the dialog animates out.
    if (!isOpen) {
      return;
    }

    const dialog = dialogRef.current;
    const isCurrent = () => dialog === dialogRef.current;
    setBusy(pending ?? "all");
    setPurgeError(undefined);

    try {
      await filesRef.current.purge(pending);

      if (isCurrent()) {
        close();
      }

      await refresh();
    } catch (error) {
      const show = isCurrent() ? setPurgeError : setActionError;
      show(
        `Couldn't ${pending ? `delete ${pending}` : "empty the trash"}: ${error instanceof Error ? error.message : String(error)}`
      );

      return;
    } finally {
      setBusy(undefined);
    }

    onChanged?.();
  }, [close, isOpen, pending, refresh, onChanged]);

  const open = (key?: string) => {
    dialogRef.current += 1;
    setPending(key);
    setPurgeError(undefined);
    setActionError(undefined);
    setIsOpen(true);
  };

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {trashed.length > 0 && (
        <div className="flex items-center justify-between">
          <p className="text-muted-foreground text-xs">
            {trashed.length} in trash
          </p>
          <Button
            disabled={busy !== undefined}
            onClick={() => open()}
            size="sm"
            type="button"
            variant="ghost"
          >
            <TrashIcon />
            Empty trash
          </Button>
        </div>
      )}

      {isLoading && !trashed.length && (
        <div className="text-muted-foreground flex items-center justify-center gap-2 p-8 text-sm">
          <Loader2Icon className="size-4 animate-spin" /> Loading…
        </div>
      )}

      {!(isLoading || listError || trashed.length) && (
        <div className="text-muted-foreground flex flex-col items-center gap-1 p-8 text-center text-sm">
          <TrashIcon className="size-6" />
          Trash is empty.
        </div>
      )}

      {actionError && (
        <p className="text-destructive text-xs" role="alert">
          {actionError}
        </p>
      )}

      <ul className="flex flex-col gap-2">
        {trashed.map((item) => (
          <li
            className="border-border flex items-center gap-3 rounded-lg border p-2"
            key={item.key}
          >
            <span className="bg-muted text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded">
              <Trash2Icon className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{item.key}</p>
              <p className="text-muted-foreground text-xs">
                {formatBytes(item.size)}
                {item.lastModified
                  ? ` · ${new Date(item.lastModified).toLocaleDateString()}`
                  : ""}
              </p>
            </div>
            <Button
              disabled={busy !== undefined}
              onClick={() => {
                void restore(item.key);
              }}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              {busy === item.key ? (
                <Loader2Icon className="animate-spin" />
              ) : (
                <RotateCcwIcon />
              )}
              <span className="sr-only">Restore {item.key}</span>
            </Button>
            <Button
              disabled={busy !== undefined}
              onClick={() => open(item.key)}
              size="icon-sm"
              type="button"
              variant="destructive"
            >
              <Trash2Icon />
              <span className="sr-only">Delete {item.key} forever</span>
            </Button>
          </li>
        ))}
      </ul>

      {listError && !isLoading && (
        <div
          className="text-destructive flex flex-col items-center gap-2 p-6 text-center text-sm"
          role="alert"
        >
          <span>Couldn't list the trash: {listError}</span>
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
      )}

      <Dialog onOpenChange={(next) => !next && close()} open={isOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {pending ? "Delete forever?" : "Empty the trash?"}
            </DialogTitle>
            <DialogDescription>
              {pending
                ? `"${pending}" will be permanently deleted. This can't be undone.`
                : "Every item in the trash will be permanently deleted. This can't be undone."}
            </DialogDescription>
          </DialogHeader>
          {purgeError && (
            <p className="text-destructive text-sm" role="alert">
              {purgeError}
            </p>
          )}
          <DialogFooter>
            <Button onClick={close} type="button" variant="outline">
              Cancel
            </Button>
            <Button
              disabled={busy !== undefined}
              onClick={() => {
                void purge();
              }}
              type="button"
              variant="destructive"
            >
              {busy !== undefined && <Loader2Icon className="animate-spin" />}
              Delete forever
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
