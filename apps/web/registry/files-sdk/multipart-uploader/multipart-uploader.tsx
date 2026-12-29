"use client";

import { cn } from "cn";
import type { UseFilesResult } from "files-sdk/react";
import { FileIcon, Loader2Icon, UploadIcon, XIcon } from "lucide-react";
import { useCallback, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";

type QueueStatus = "pending" | "uploading" | "success" | "error" | "cancelled";

interface QueueItem {
  id: number;
  file: File;
  status: QueueStatus;
  /** 0–1. */
  progress: number;
  key?: string;
  error?: string;
}

export interface MultipartUploaderProps {
  /** A `useFiles()` instance — uploads through it. */
  files: UseFilesResult;
  /**
   * Key prefix (folder) for explicit keys, e.g. `"docs/"`. Files then stream
   * through the gateway, so S3-family adapters write large ones as multipart
   * uploads. Empty = the server mints keys and each file goes up in a single
   * request to a presigned URL (or through the gateway when the adapter can't
   * sign).
   */
  prefix?: string;
  /** `accept` attribute for the file input. */
  accept?: string;
  /** Parallel uploads. Default 3. */
  concurrency?: number;
  /** Called after each successful upload; `data` is what the gateway's `onUploadComplete` returned. */
  onUploaded?: (entry: { key: string; name: string; data?: unknown }) => void;
  className?: string;
}

/**
 * Multi-file queue uploader. Files upload with bounded concurrency and live
 * per-file progress. With `prefix` set, each file streams through the gateway
 * into `files.upload(key, stream)`, which the S3-family adapters split into a
 * multipart upload once the file is large enough; without one, each file goes
 * up in a single request. Cancel aborts this uploader's files in flight (they
 * show "Cancelled" and can be retried), leaves files that hadn't started queued,
 * and doesn't touch other calls made through the same `useFiles()` instance.
 */
export const MultipartUploader = ({
  files,
  prefix = "",
  accept,
  concurrency = 3,
  onUploaded,
  className,
}: MultipartUploaderProps) => {
  const idRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  // Each start() is a run with its own controller, which cancel() aborts.
  // Workers check it before pulling the next file.
  const runRef = useRef<AbortController>(null);
  // Ids removed while a run is in progress — workers pull from a snapshot, so
  // they skip these instead of uploading a file the user took off the list.
  const removedRef = useRef(new Set<number>());

  const patch = useCallback((id: number, next: Partial<QueueItem>) => {
    setQueue((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...next } : item))
    );
  }, []);

  const add = useCallback((list: FileList | null) => {
    if (!list?.length) {
      return;
    }

    const additions: QueueItem[] = [...list].map((file) => {
      const id = idRef.current;
      idRef.current += 1;

      return { file, id, progress: 0, status: "pending" };
    });

    setQueue((prev) => [...prev, ...additions]);
  }, []);

  const start = useCallback(async () => {
    const pending = queue.filter(
      (item) => item.status === "pending" || item.status === "cancelled"
    );

    if (!pending.length) {
      return;
    }

    // Anything removed before now is already out of this run's snapshot.
    removedRef.current.clear();
    const run = new AbortController();
    runRef.current = run;
    const { signal } = run;
    setIsUploading(true);

    let cursor = 0;

    const worker = async () => {
      while (!signal.aborted && cursor < pending.length) {
        const item = pending[cursor];
        cursor += 1;

        if (removedRef.current.has(item.id)) {
          continue;
        }

        patch(item.id, { error: undefined, progress: 0, status: "uploading" });

        try {
          const onProgress = (p: { fraction: number }) =>
            patch(item.id, { progress: p.fraction });

          const result = prefix
            ? // eslint-disable-next-line no-await-in-loop -- bounded-concurrency worker pulls items from a shared queue; each upload runs in order within its worker
              await files.upload(`${prefix}${item.file.name}`, item.file, {
                contentType: item.file.type,
                onProgress,
                signal,
              })
            : // eslint-disable-next-line no-await-in-loop -- bounded-concurrency worker pulls items from a shared queue; each upload runs in order within its worker
              await files.upload(item.file, { onProgress, signal });

          patch(item.id, { key: result.key, progress: 1, status: "success" });
          // In its own microtask, so a callback that throws is reported as the
          // page's error, not as this upload's.
          queueMicrotask(() =>
            onUploaded?.({
              key: result.key,
              name: item.file.name,
              ...(result.data !== undefined && { data: result.data }),
            })
          );
        } catch (error) {
          // An upload cut off by Cancel rejects too; keep it "cancelled" (and
          // retryable) rather than reporting the abort as a failure.
          patch(
            item.id,
            signal.aborted
              ? { error: undefined, progress: 0, status: "cancelled" }
              : {
                  error:
                    error instanceof Error ? error.message : "Upload failed",
                  status: "error",
                }
          );
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, pending.length) }, worker)
    );

    if (run === runRef.current) {
      setIsUploading(false);
    }
  }, [concurrency, files, onUploaded, patch, prefix, queue]);

  const cancel = useCallback(() => {
    runRef.current?.abort();
    setIsUploading(false);
    setQueue((prev) =>
      prev.map((item) =>
        item.status === "uploading"
          ? { ...item, error: undefined, progress: 0, status: "cancelled" }
          : item
      )
    );
  }, []);

  const remove = useCallback((id: number) => {
    removedRef.current.add(id);
    setQueue((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pendingCount = queue.filter(
    (item) => item.status === "pending" || item.status === "cancelled"
  ).length;

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {/* The file input sits beside the button, not inside it: interactive
          content can't nest in a <button>. */}
      <input
        accept={accept}
        aria-label="Add files"
        className="hidden"
        multiple
        onChange={(event) => {
          add(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
        ref={inputRef}
        type="file"
      />
      <Button
        className="flex h-auto flex-col items-center justify-center gap-2 p-6 whitespace-normal"
        onClick={() => inputRef.current?.click()}
        type="button"
        variant="outline"
      >
        <UploadIcon className="text-muted-foreground size-5" />
        <span className="text-sm font-medium">Add files</span>
        <span className="text-muted-foreground text-xs">
          {prefix
            ? "Files stream through your server; S3-compatible storage writes large ones in parts."
            : "Each file uploads in a single request."}
        </span>
      </Button>

      {queue.length > 0 && (
        <ul className="flex flex-col gap-2">
          {queue.map((item) => (
            <li className="flex flex-col gap-1.5" key={item.id}>
              <div className="flex items-center gap-2 text-sm">
                <FileIcon className="text-muted-foreground size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  {item.file.name}
                </span>
                {item.status === "uploading" ? (
                  <Loader2Icon className="text-muted-foreground size-4 animate-spin" />
                ) : (
                  <Button
                    aria-label={`Remove ${item.file.name}`}
                    className="text-muted-foreground"
                    onClick={() => remove(item.id)}
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                  >
                    <XIcon />
                  </Button>
                )}
              </div>
              {(item.status === "uploading" || item.status === "success") && (
                // `aria-valuenow` is passed explicitly because shadcn's
                // Radix-based Progress never hands `value` to the element.
                <Progress
                  aria-label={item.file.name}
                  aria-valuenow={Math.round(item.progress * 100)}
                  value={item.progress * 100}
                />
              )}
              {item.error && (
                <p className="text-destructive text-xs">{item.error}</p>
              )}
              {item.status === "cancelled" && (
                <p className="text-muted-foreground text-xs">Cancelled</p>
              )}
            </li>
          ))}
        </ul>
      )}

      {queue.length > 0 && (
        <div className="flex gap-2">
          <Button
            disabled={!pendingCount || isUploading}
            onClick={() => {
              void start();
            }}
            type="button"
          >
            {isUploading
              ? "Uploading…"
              : `Upload ${pendingCount} file${pendingCount === 1 ? "" : "s"}`}
          </Button>
          {isUploading && (
            <Button onClick={cancel} type="button" variant="outline">
              Cancel
            </Button>
          )}
        </div>
      )}
    </div>
  );
};
