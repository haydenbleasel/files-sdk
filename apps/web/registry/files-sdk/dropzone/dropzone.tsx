"use client";

import { cn } from "cn";
import type { UseFilesResult } from "files-sdk/react";
import {
  CheckCircle2Icon,
  Loader2Icon,
  UploadIcon,
  XCircleIcon,
} from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";

export interface UploadedEntry {
  key: string;
  /** Display name — the relative path for folder uploads, else the file name. */
  name: string;
  /** What the gateway's `onUploadComplete` returned for this file, if anything. */
  data?: unknown;
}

interface PendingFile {
  file: File;
  /** Path relative to the picked/dropped root (e.g. `docs/guide.md`). Empty for plain files. */
  path: string;
}

/** A dropped file or folder the browser couldn't read. */
interface UnreadableEntry {
  name: string;
  error: Error;
}

interface DropzoneContextValue {
  accept?: string;
  directory: boolean;
  maxFiles: number;
  maxSize?: number;
  isUploading: boolean;
  uploaded: UploadedEntry[];
  /** Failure summary for the most recent batch, until the next upload starts. */
  error?: string;
  /** Id for the success summary, which the zone uses as part of its description. */
  contentId: string;
  open: () => void;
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
 * Whether `file` satisfies an `accept` string the way the file picker does:
 * comma-separated `.ext` suffixes, `type/*` wildcards, or exact MIME types.
 * Dropped files bypass the picker's filter, so they're checked with this.
 */
const matchesAccept = (file: File, accept: string | undefined): boolean => {
  const tokens = (accept ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);

  if (!tokens.length) {
    return true;
  }

  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();

  return tokens.some((token) => {
    if (token.startsWith(".")) {
      return name.endsWith(token);
    }

    if (token.endsWith("/*")) {
      return type.startsWith(token.slice(0, -1));
    }

    return type === token;
  });
};

const DropzoneContext = createContext<DropzoneContextValue | null>(null);

const useDropzoneContext = (): DropzoneContextValue => {
  const ctx = useContext(DropzoneContext);

  if (!ctx) {
    throw new Error("Dropzone components must be used inside <Dropzone>.");
  }

  return ctx;
};

/**
 * Drain a directory reader — `readEntries` returns results in batches of ≤100.
 * A read that fails partway is passed to `onError` and keeps what came before.
 */
const readAllEntries = (
  reader: FileSystemDirectoryReader,
  onError: (error: Error) => void
): Promise<FileSystemEntry[]> =>
  // oxlint-disable-next-line promise/avoid-new -- readEntries is callback-only; there is no promise API to reuse
  new Promise((resolve) => {
    const entries: FileSystemEntry[] = [];

    const stop = (cause: DOMException): void => {
      onError(cause);
      resolve(entries);
    };

    const drain = (): void => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(entries);

          return;
        }

        entries.push(...batch);
        drain();
      }, stop);
    };

    drain();
  });

const entryFile = (entry: FileSystemFileEntry): Promise<File> =>
  // oxlint-disable-next-line promise/avoid-new -- FileSystemFileEntry.file is callback-only; there is no promise API to reuse
  new Promise((resolve, reject) => {
    entry.file(resolve, reject);
  });

// `isFile` / `isDirectory` discriminate the entry subtype at runtime; lib.dom
// only types them as plain booleans, so name the narrowing here.
const isFileEntry = (entry: FileSystemEntry): entry is FileSystemFileEntry =>
  entry.isFile;

const isDirectoryEntry = (
  entry: FileSystemEntry
): entry is FileSystemDirectoryEntry => entry.isDirectory;

/** Flatten an entry into files, collecting what can't be read in `unreadable`. */
const traverseEntry = async (
  entry: FileSystemEntry,
  unreadable: UnreadableEntry[]
): Promise<PendingFile[]> => {
  // fullPath is absolute (`/folder/sub/file.txt`) — strip the leading slash so
  // keys mirror webkitRelativePath and include the dropped folder's name.
  const path = entry.fullPath.slice(1);

  const skip = (error: Error): void => {
    unreadable.push({ error, name: path });
  };

  if (isFileEntry(entry)) {
    try {
      return [{ file: await entryFile(entry), path }];
    } catch (error) {
      skip(error instanceof Error ? error : new Error(String(error)));

      return [];
    }
  }

  if (isDirectoryEntry(entry)) {
    const children = await readAllEntries(entry.createReader(), skip);

    const nested = await Promise.all(
      children.map((child) => traverseEntry(child, unreadable))
    );

    return nested.flat();
  }

  return [];
};

/**
 * Flatten a drop into files. Entries must be grabbed synchronously — the
 * DataTransfer goes inert once the event handler yields — after which directory
 * traversal can run async. Plain files keep an empty path so the server can
 * still mint their keys.
 */
const collectDropped = async (
  dataTransfer: DataTransfer
): Promise<{ pending: PendingFile[]; unreadable: UnreadableEntry[] }> => {
  const unreadable: UnreadableEntry[] = [];
  const flat: PendingFile[] = [];
  const directories: FileSystemEntry[] = [];

  for (const item of dataTransfer.items) {
    if (item.kind !== "file") {
      continue;
    }

    const entry = item.webkitGetAsEntry?.();

    if (entry?.isDirectory) {
      directories.push(entry);
      continue;
    }

    const file = item.getAsFile();

    if (file) {
      flat.push({ file, path: "" });
    }
  }

  if (flat.length === 0 && directories.length === 0) {
    const pending = [...dataTransfer.files].map((file) => ({ file, path: "" }));

    return { pending, unreadable };
  }

  const nested = await Promise.all(
    directories.map((entry) => traverseEntry(entry, unreadable))
  );

  return { pending: [...flat, ...nested.flat()], unreadable };
};

const failureMessage = (failures: string[]): string =>
  failures.length === 1
    ? `Upload failed: ${failures[0]}`
    : `${failures.length} uploads failed: ${failures.join(", ")}`;

export interface DropzoneProps {
  /** A `useFiles()` instance — the dropzone uploads through it. */
  files: UseFilesResult;
  /** Key prefix (folder) for explicit keys, e.g. `"docs/"`. Empty = server mints the key. */
  prefix?: string;
  /**
   * Accepted file types, e.g. `"image/*"` or `".pdf,.docx"` — the file input's
   * `accept` filter, also enforced on dropped files (non-matching files are
   * reported as failed).
   */
  accept?: string;
  /**
   * Accept whole folders: the picker selects a directory and dropped folders
   * are traversed recursively, with relative paths preserved in keys
   * (`prefix + folder/sub/file.ext`).
   */
  directory?: boolean;
  /** Max files per drop. Default 1, or unlimited when `directory` is set. */
  maxFiles?: number;
  /** Max bytes per file; larger files are reported as failed. */
  maxSize?: number;
  /** Called after each successful upload. */
  onUploaded?: (entry: UploadedEntry) => void;
  /**
   * Called for each file that fails to upload or is rejected client-side. For a
   * dropped file or folder the browser couldn't read, `file` is an empty
   * stand-in carrying its name.
   */
  onError?: (error: Error, file: File) => void;
  className?: string;
  children?: ReactNode;
}

/**
 * Drag-and-drop (or click) upload area wired to `files-sdk/react`. Compose with
 * `<DropzoneContent />`, `<DropzoneEmptyState />` and `<DropzoneError />`, or
 * pass your own children. The prompt stays visible after uploads so users can
 * keep adding files. The zone is a `<button>`, so custom children should be
 * phrasing content (spans, icons, text) rather than `<div>`s or `<p>`s. Its
 * accessible name is the prompt; the success and error summaries describe it,
 * and errors are announced through a polite live region.
 */
export const Dropzone = ({
  files,
  prefix = "",
  accept,
  directory = false,
  maxFiles: maxFilesProp,
  maxSize,
  onUploaded,
  onError,
  className,
  children,
}: DropzoneProps) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const [isDragActive, setIsDragActive] = useState(false);
  const [uploaded, setUploaded] = useState<UploadedEntry[]>([]);

  // `attempt` numbers each batch so the live region re-announces a repeated
  // message (two oversize drops in a row) instead of skipping it.
  const [failure, setFailure] = useState<{
    attempt: number;
    message: string;
  }>();

  const attemptRef = useRef(0);
  const contentId = useId();
  const statusId = useId();
  const errorMessage = failure?.message;

  const maxFiles = maxFilesProp ?? (directory ? Number.POSITIVE_INFINITY : 1);

  // An upload started anywhere on the shared `files` instance (a retry from
  // the page, another uploader) supersedes the last batch's failure, so clear
  // it rather than leave a stale error on the zone. The dropzone's own batches
  // clear it up front and set it once they end, when nothing is in flight.
  const wasUploading = useRef(files.isUploading);
  useEffect(() => {
    if (files.isUploading && !wasUploading.current) {
      setFailure(undefined);
    }

    wasUploading.current = files.isUploading;
  }, [files.isUploading]);

  const upload = useCallback(
    async (pending: PendingFile[], unreadable: UnreadableEntry[] = []) => {
      if (!pending.length && !unreadable.length) {
        return;
      }

      attemptRef.current += 1;
      const attempt = attemptRef.current;
      setFailure(undefined);
      const failures: string[] = [];

      // Callbacks run in their own microtask, so one that throws is reported as
      // the page's error. It can't mark a stored file as failed, or stop the
      // rest of the batch.
      const fail = (name: string, file: File, cause: Error): void => {
        failures.push(`${name} (${cause.message})`);
        queueMicrotask(() => onError?.(cause, file));
      };

      for (const { error, name } of unreadable) {
        fail(name, new File([], name), error);
      }

      const batch = pending.slice(0, maxFiles);

      for (const { file, path } of batch) {
        const name = path || file.name;

        if (!matchesAccept(file, accept)) {
          fail(name, file, new Error(`not an accepted file type (${accept})`));
          continue;
        }

        if (maxSize && file.size > maxSize) {
          fail(name, file, new Error(`larger than ${formatBytes(maxSize)}`));
          continue;
        }

        let key: string | undefined;

        if (path) {
          key = `${prefix}${path}`;
        } else if (prefix) {
          key = `${prefix}${file.name}`;
        }

        try {
          const result = key
            ? // eslint-disable-next-line no-await-in-loop -- uploads run sequentially to avoid firing an unbounded burst of parallel requests at the server
              await files.upload(key, file, { contentType: file.type })
            : // eslint-disable-next-line no-await-in-loop -- uploads run sequentially to avoid firing an unbounded burst of parallel requests at the server
              await files.upload(file);

          const entry: UploadedEntry = {
            key: result.key,
            name,
            ...(result.data !== undefined && { data: result.data }),
          };

          setUploaded((prev) => [...prev, entry]);
          queueMicrotask(() => onUploaded?.(entry));
        } catch (error) {
          fail(
            name,
            file,
            error instanceof Error ? error : new Error(String(error))
          );
        }
      }

      if (pending.length > batch.length) {
        const skipped = pending.length - batch.length;
        failures.push(
          `${skipped} file${skipped === 1 ? "" : "s"} over the ${maxFiles}-file limit`
        );
      }

      if (failures.length) {
        setFailure({ attempt, message: failureMessage(failures) });
      }
    },
    [accept, files, maxFiles, maxSize, onError, onUploaded, prefix]
  );

  // Called synchronously from the drop event so collectDropped can grab the
  // DataTransfer entries before the handler yields.
  const handleDrop = useCallback(
    async (dataTransfer: DataTransfer) => {
      const { pending, unreadable } = await collectDropped(dataTransfer);
      await upload(pending, unreadable);
    },
    [upload]
  );

  const open = useCallback(() => inputRef.current?.click(), []);

  const contextValue = useMemo(
    () => ({
      accept,
      contentId,
      directory,
      error: errorMessage,
      isUploading: files.isUploading,
      maxFiles,
      maxSize,
      open,
      uploaded,
    }),
    [
      accept,
      contentId,
      directory,
      errorMessage,
      files.isUploading,
      maxFiles,
      maxSize,
      open,
      uploaded,
    ]
  );

  // The file input sits beside the button, not inside it (interactive
  // content can't nest in a <button>), and every built-in state renders
  // phrasing content (spans) so the button's content model stays valid.
  //
  // While uploading, the zone is only *marked* disabled (`aria-disabled`), not
  // given the `disabled` attribute: a disabled button gets no drag events (and
  // the Button's `disabled:pointer-events-none` lets them fall through), so a
  // file dropped mid-upload would reach the page and the browser would
  // navigate away to open it. Keeping the handlers live lets the drop be
  // swallowed and ignored instead.
  //
  // A button's content is its accessible name, so the success and error
  // summaries inside it are hidden from assistive tech (the prompt alone names
  // the zone) and wired up as its description instead. The error is also
  // mirrored into a polite live region beside the button, so it's announced
  // when it appears rather than only when the zone is next focused.
  const busy = files.isUploading;

  const describedBy =
    [uploaded.length ? contentId : "", errorMessage ? statusId : ""]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <DropzoneContext.Provider value={contextValue}>
      <Button
        aria-describedby={describedBy}
        aria-disabled={busy || undefined}
        className={cn(
          "relative flex h-auto w-full flex-col items-center justify-center gap-2 overflow-hidden p-8 whitespace-normal",
          isDragActive && "border-primary ring-primary ring-1",
          busy && "cursor-not-allowed opacity-50",
          className
        )}
        onClick={() => {
          if (!busy) {
            open();
          }
        }}
        onDragLeave={() => setIsDragActive(false)}
        onDragOver={(event) => {
          event.preventDefault();
          setIsDragActive(!busy);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setIsDragActive(false);

          if (!busy) {
            void handleDrop(event.dataTransfer);
          }
        }}
        type="button"
        variant="outline"
      >
        {children}
      </Button>
      <input
        accept={accept}
        aria-label="Upload files"
        className="hidden"
        multiple={maxFiles > 1}
        onChange={(event) => {
          const picked = [...(event.currentTarget.files ?? [])].map((file) => ({
            file,
            path: file.webkitRelativePath || "",
          }));

          void upload(picked);
          event.currentTarget.value = "";
        }}
        ref={(node) => {
          inputRef.current = node;
          // React's types don't know the non-standard directory-picker
          // attribute, so set it imperatively.
          node?.toggleAttribute("webkitdirectory", directory);
        }}
        type="file"
      />
      {/* <output> is a status live region; aria-live is spelled out for
          screen readers that don't map the element's implicit role. */}
      <output aria-live="polite" className="sr-only" id={statusId}>
        {failure && <span key={failure.attempt}>{failure.message}</span>}
      </output>
    </DropzoneContext.Provider>
  );
};

export interface DropzoneEmptyStateProps {
  className?: string;
  children?: ReactNode;
}

/** Default prompt — stays visible after uploads so more files can be added. */
export const DropzoneEmptyState = ({
  className,
  children,
}: DropzoneEmptyStateProps) => {
  const { accept, directory, isUploading, maxFiles, maxSize } =
    useDropzoneContext();

  if (children) {
    return <span className={cn("block", className)}>{children}</span>;
  }

  let countLabel = "1 file";

  if (directory) {
    countLabel = Number.isFinite(maxFiles)
      ? `folder · up to ${maxFiles} files`
      : "folder upload";
  } else if (maxFiles > 1) {
    countLabel = `up to ${maxFiles} files`;
  }

  const prompt = directory
    ? "Drag & drop a folder or click to upload"
    : "Drag & drop or click to upload";

  return (
    <span
      className={cn(
        "flex flex-col items-center justify-center gap-1 text-center",
        className
      )}
    >
      {isUploading ? (
        <Loader2Icon className="text-muted-foreground size-6 animate-spin" />
      ) : (
        <UploadIcon className="text-muted-foreground size-6" />
      )}
      <span className="text-sm font-medium">
        {isUploading ? "Uploading…" : prompt}
      </span>
      <span className="text-muted-foreground text-xs">
        {accept ? `${accept} · ` : ""}
        {countLabel}
        {maxSize ? ` · max ${formatBytes(maxSize)}` : ""}
      </span>
    </span>
  );
};

export interface DropzoneContentProps {
  className?: string;
  children?: ReactNode;
}

/** Success summary shown once one or more uploads have completed. */
export const DropzoneContent = ({
  className,
  children,
}: DropzoneContentProps) => {
  const { contentId, uploaded } = useDropzoneContext();

  if (!uploaded.length) {
    return null;
  }

  // Hidden from the zone's accessible name; the zone points its
  // `aria-describedby` at this id instead.
  if (children) {
    return (
      <span
        aria-hidden="true"
        className={cn("block", className)}
        id={contentId}
      >
        {children}
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn("flex items-center gap-1.5 text-sm font-medium", className)}
      id={contentId}
    >
      <CheckCircle2Icon className="text-primary size-4" />
      {uploaded.length === 1
        ? `Uploaded ${uploaded[0].name}`
        : `${uploaded.length} files uploaded`}
    </span>
  );
};

export interface DropzoneErrorProps {
  className?: string;
  children?: ReactNode;
}

/**
 * Failure summary — renders only when the most recent batch had errors, and
 * clears as soon as another upload starts on the same `files` instance.
 */
export const DropzoneError = ({ className, children }: DropzoneErrorProps) => {
  const { error } = useDropzoneContext();

  if (!error) {
    return null;
  }

  // Visual only: the zone announces the same error from its own live region
  // and describes itself with it, so keep it out of the zone's name.
  if (children) {
    return (
      <span aria-hidden="true" className={cn("block", className)}>
        {children}
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        "text-destructive flex items-center gap-1.5 text-sm",
        className
      )}
    >
      <XCircleIcon className="size-4" />
      {error}
    </span>
  );
};
