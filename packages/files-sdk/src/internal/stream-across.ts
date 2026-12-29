import type { Files } from "../index.js";

interface StreamAcrossOptions {
  from: string;
  to: string;
  /** Forward user metadata: `false` when the destination can't store it. */
  keepMetadata: boolean;
  signalOpt: { signal?: AbortSignal };
}

/** Stream one object of `source` to `dest`, for `transfer()` and `sync()`. */
export const streamAcross = async (
  source: Files,
  dest: Files,
  { from, keepMetadata, signalOpt, to }: StreamAcrossOptions
): Promise<void> => {
  const file = await source.download(from, { as: "stream", ...signalOpt });
  const body = file.stream();

  try {
    await dest.upload(to, body, {
      contentType: file.contentType,
      ...(keepMetadata && file.metadata && { metadata: file.metadata }),
      ...signalOpt,
    });
  } catch (error) {
    // The destination failed without draining the source (auth error, rejected
    // metadata, a fail-closed plugin). Cancel the open stream so its HTTP
    // response / file handle is released, instead of leaking one per failed
    // key. A locked stream is held by the failed consumer; nothing to release.
    if (!body.locked) {
      try {
        await body.cancel();
      } catch {
        // Best-effort cleanup — the per-key error is what matters.
      }
    }

    throw error;
  }
};
