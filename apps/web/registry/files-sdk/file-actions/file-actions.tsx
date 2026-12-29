"use client";

import { cn } from "cn";
import type { UseFilesResult } from "files-sdk/react";
import {
  CopyIcon,
  DownloadIcon,
  FolderInputIcon,
  Loader2Icon,
  MoreHorizontalIcon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useRef, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";

export interface FileActionsProps {
  /** A `useFiles()` instance — every action runs through it. */
  files: UseFilesResult;
  /** The key the actions operate on. */
  fileKey: string;
  /** Called after a successful copy/rename/move/delete so the parent can refresh. */
  onChanged?: () => void;
  /**
   * Custom trigger content, rendered inside the trigger button. Defaults to a
   * styled `⋯` icon whose screen-reader label is "Actions for" plus the key;
   * custom content becomes the trigger's accessible name, so make it name the
   * file.
   */
  children?: ReactNode;
  className?: string;
}

type Action = "copy" | "rename" | "move" | "delete";

const TITLES: Record<Action, string> = {
  copy: "Copy to",
  delete: "Delete file",
  move: "Move to",
  rename: "Rename file",
};

const parentOf = (key: string): string => {
  const slash = key.lastIndexOf("/");

  return slash === -1 ? "" : key.slice(0, slash + 1);
};

/**
 * The key a copy, rename or move writes to. Rename and move are both a
 * `move()`; rename re-attaches the parent prefix.
 */
const targetOf = (action: Action, key: string, dest: string): string =>
  action === "rename" ? parentOf(key) + dest : dest;

/** What to ask before writing to `target`, or `undefined` when it's free. */
const overwriteWarning = async (
  files: UseFilesResult,
  target: string
): Promise<string | undefined> => {
  try {
    return (await files.exists(target))
      ? `${target} already exists. Replace it?`
      : undefined;
  } catch {
    // Usually `authorize` refusing `exists`. The write may still be allowed,
    // so say what isn't known instead of blocking it.
    return `Couldn't check whether ${target} already exists. Replace it if it does?`;
  }
};

/**
 * A `⋯` actions menu for a single key — download, copy, rename, move and delete,
 * all routed through the `useFiles()` instance you pass in. Copy/rename/move open
 * a small prompt for the destination, and ask before they replace a file that's
 * already there; delete confirms first. A failed action is shown in its dialog
 * (download has none, so its failure surfaces through the hook's `files.error`,
 * as does one whose dialog was dismissed while it ran).
 */
export const FileActions = ({
  files,
  fileKey,
  onChanged,
  children,
  className,
}: FileActionsProps) => {
  const [isOpen, setIsOpen] = useState(false);
  // What the dialog is for. Kept when it closes, so its text and fields don't
  // change while it animates out.
  const [action, setAction] = useState<Action>("copy");
  const [dest, setDest] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  // Kept with the key it's about, so editing the destination drops it.
  const [warned, setWarned] = useState<{ message: string; target: string }>();

  // Each opened or dismissed dialog takes a ticket, so an action still running
  // from an earlier one can't close, unlock or put its error in this one.
  const dialogRef = useRef(0);

  const close = useCallback(() => {
    dialogRef.current += 1;
    setIsOpen(false);
  }, []);

  const open = useCallback(
    (next: Action) => {
      const parent = parentOf(fileKey);
      dialogRef.current += 1;
      setAction(next);
      // Rename edits just the basename; copy/move edit the whole key.
      setDest(next === "rename" ? fileKey.slice(parent.length) : fileKey);
      setBusy(false);
      setActionError(undefined);
      setWarned(undefined);
      setIsOpen(true);
    },
    [fileKey]
  );

  const download = useCallback(async () => {
    try {
      const file = await files.download(fileKey);
      const blob = await file.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.download = fileKey.split("/").pop() ?? fileKey;
      anchor.href = url;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch {
      // `useFiles` re-throws after mirroring the failure to `files.error`;
      // catch here so a menu click never leaves an unhandled rejection.
    }
  }, [files, fileKey]);

  const isRename = action === "rename";
  const isDelete = action === "delete";
  const target = targetOf(action, fileKey, dest);
  const warning = warned?.target === target ? warned.message : undefined;

  const confirm = useCallback(async () => {
    // The buttons still work while the dialog animates out.
    if (!isOpen) {
      return;
    }

    const dialog = dialogRef.current;
    const isCurrent = () => dialog === dialogRef.current;
    setBusy(true);
    setActionError(undefined);

    try {
      if (action === "delete") {
        await files.delete(fileKey);
      } else {
        // A copy or move replaces whatever is at the destination, so the
        // first confirm only checks, and the second one goes ahead.
        const message = warning
          ? undefined
          : await overwriteWarning(files, target);

        if (!isCurrent()) {
          return;
        }

        if (message) {
          setBusy(false);
          setWarned({ message, target });

          return;
        }

        await (action === "copy"
          ? files.copy(fileKey, target)
          : files.move(fileKey, target));
      }
    } catch (error) {
      // Keep the dialog open with the reason so the user can fix the
      // destination or retry (the hook also mirrors it to `files.error`).
      if (isCurrent()) {
        setBusy(false);
        setActionError(error instanceof Error ? error.message : String(error));
      }

      return;
    }

    if (isCurrent()) {
      close();
    }

    // Outside the `try`, so a callback that throws doesn't read as a failed
    // action.
    onChanged?.();
  }, [action, close, files, fileKey, isOpen, onChanged, target, warning]);

  let confirmLabel = "Confirm";

  if (isDelete) {
    confirmLabel = "Delete";
  } else if (warning) {
    confirmLabel = "Replace";
  }

  return (
    <>
      <DropdownMenu>
        {/* Styled via buttonVariants instead of asChild-wrapping a Button: the
            trigger must work on shadcn's Radix, Base UI and UI SDK bases, and
            only Radix has asChild (on the other two, nesting a Button renders
            <button> inside <button>). */}
        <DropdownMenuTrigger
          className={cn(
            !children && buttonVariants({ size: "icon-sm", variant: "ghost" }),
            className
          )}
        >
          {children ?? (
            <>
              <MoreHorizontalIcon />
              {/* Named after the key so a list of rows has distinguishable
                  triggers, not a column of identical "Actions" buttons. */}
              <span className="sr-only">Actions for {fileKey}</span>
            </>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {/* onClick rather than onSelect: Base UI menu items have no onSelect
              prop, while Radix, Base UI and UI SDK items all fire a real click
              on both pointer and keyboard selection, so onClick works on every
              supported base. */}
          <DropdownMenuItem
            onClick={() => {
              void download();
            }}
          >
            <DownloadIcon />
            Download
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => open("copy")}>
            <CopyIcon />
            Copy
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => open("rename")}>
            <PencilIcon />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => open("move")}>
            <FolderInputIcon />
            Move
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={() => open("delete")}
            variant="destructive"
          >
            <Trash2Icon />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog onOpenChange={(next) => !next && close()} open={isOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{TITLES[action]}</DialogTitle>
            <DialogDescription className="truncate">
              {fileKey}
            </DialogDescription>
          </DialogHeader>

          {!isDelete && (
            <Input
              aria-label={isRename ? "New name" : "Destination key"}
              autoFocus
              onChange={(event) => setDest(event.target.value)}
              placeholder={isRename ? "New name" : "Destination key"}
              value={dest}
            />
          )}

          {warning && (
            <p className="min-w-0 text-sm break-words" role="alert">
              {warning}
            </p>
          )}

          {actionError && (
            <p className="text-destructive text-sm" role="alert">
              {actionError}
            </p>
          )}

          <DialogFooter>
            <Button onClick={close} type="button" variant="outline">
              Cancel
            </Button>
            {/* Only marked disabled while it runs, so it keeps focus for the
                second press. The rest of a double-click (`detail` 2 and up)
                doesn't count as that press. */}
            <Button
              aria-disabled={busy || undefined}
              className={cn(busy && "cursor-not-allowed opacity-50")}
              disabled={!isDelete && (!dest.trim() || target === fileKey)}
              onClick={(event) => {
                if (!busy && event.detail < 2) {
                  void confirm();
                }
              }}
              type="button"
              variant={isDelete || warning ? "destructive" : "default"}
            >
              {busy && <Loader2Icon className="animate-spin" />}
              {confirmLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
};
