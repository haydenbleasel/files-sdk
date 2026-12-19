import type { Files } from "../../index.js";
import { FilesError } from "../errors.js";
import { toolError } from "./errors.js";
import { DEFAULT_MAX_DOWNLOAD_BYTES, MAX_DOWNLOAD_BYTES } from "./schemas.js";
import type {
  CopyFileInput,
  DeleteFileInput,
  DownloadFileInput,
  GetFileMetadataInput,
  GetFileUrlInput,
  ListFilesInput,
  SignUploadUrlInput,
  UploadFileInput,
} from "./schemas.js";

const BASE64_CHUNK_SIZE = 0x80_00;

const base64ToBytes = (input: string): Uint8Array => {
  let binary: string;

  try {
    binary = atob(input);
  } catch (error) {
    // Bad input from the model, not a backend failure: `Invalid` comes back
    // to the model as a tool error it can fix instead of escaping execute().
    throw new FilesError(
      "Invalid",
      'content is not valid base64; pass encoding: "text" for plain text',
      error
    );
  }

  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i += 1) {
    // atob() yields one code point per byte (0-255), so the nullish coalesce
    // is a type-safety floor — it can never actually trigger inside the loop.
    bytes[i] = binary.codePointAt(i) ?? 0;
  }

  return bytes;
};

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";

  for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    binary += String.fromCodePoint(...chunk);
  }

  return btoa(binary);
};

// A refusal, not a backend failure, so never `Provider` (which retries).
const tooLarge = (key: string, size: number | string, limit: number) =>
  new FilesError(
    "Invalid",
    `File "${key}" is ${size} bytes which exceeds the maxBytes limit of ${limit}. Pass a larger maxBytes or use getFileUrl to delegate to the client.`
  );

/**
 * Drain `stream` into one buffer, refusing to hold more than `limit` bytes.
 * The `head()` pre-check can't be trusted on its own — the object can be
 * replaced between the two calls, or an adapter or plugin can report a size
 * that doesn't match the body it serves — so the cap is enforced on the bytes
 * actually read, cancelling the transfer as soon as it's exceeded.
 */
const readCapped = async (
  stream: ReadableStream<Uint8Array>,
  key: string,
  limit: number
): Promise<Uint8Array> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    // eslint-disable-next-line no-await-in-loop -- single stream reader; chunks arrive sequentially.
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    total += value.byteLength;

    if (total > limit) {
      break;
    }

    chunks.push(value);
  }

  if (total > limit) {
    // Stop the transfer so the rest of the body is never pulled.
    try {
      await reader.cancel();
    } catch {
      // Best-effort cleanup — the size error is what matters.
    }

    throw tooLarge(key, `at least ${total}`, limit);
  }

  const out = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
};

// All four agent bindings share this boundary, including those that
// propagate a rejected promise to the host instead of returning text.
const protect =
  <Input, Output>(run: (files: Files, input: Input) => Promise<Output>) =>
  async (files: Files, input: Input): Promise<Output> => {
    try {
      return await run(files, input);
    } catch (error) {
      throw toolError(error);
    }
  };

export const executors = {
  copyFile: protect(async (files: Files, { from, to }: CopyFileInput) => {
    await files.copy(from, to);

    return { copied: true as const, from, to };
  }),

  deleteFile: protect(async (files: Files, { key }: DeleteFileInput) => {
    await files.delete(key);

    return { deleted: true as const, key };
  }),

  downloadFile: protect(
    async (files: Files, { key, maxBytes, binary }: DownloadFileInput) => {
      const limit = maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;

      if (limit > MAX_DOWNLOAD_BYTES) {
        throw new FilesError(
          "Invalid",
          `maxBytes must be less than or equal to ${MAX_DOWNLOAD_BYTES}. Use getFileUrl to delegate larger downloads to the client.`
        );
      }

      // Cheap early refusal before any body is transferred.
      const meta = await files.head(key);

      if (meta.size > limit) {
        throw tooLarge(key, meta.size, limit);
      }

      // Stream the body so the cap is enforced on what's actually read, not on
      // what head() reported a moment ago.
      const file = await files.download(key, { as: "stream" });
      const bytes = await readCapped(file.stream(), key, limit);

      if (binary) {
        return {
          content: bytesToBase64(bytes),
          contentType: file.contentType,
          encoding: "base64" as const,
          key: file.key,
          size: bytes.byteLength,
        };
      }

      return {
        content: new TextDecoder().decode(bytes),
        contentType: file.contentType,
        encoding: "text" as const,
        key: file.key,
        size: bytes.byteLength,
      };
    }
  ),

  getFileMetadata: protect(
    async (files: Files, { key }: GetFileMetadataInput) => {
      const file = await files.head(key);

      return {
        contentType: file.contentType,
        etag: file.etag,
        key: file.key,
        lastModified: file.lastModified,
        metadata: file.metadata,
        size: file.size,
      };
    }
  ),

  getFileUrl: protect(
    async (
      files: Files,
      { key, expiresIn, responseContentDisposition }: GetFileUrlInput
    ) => {
      const url = await files.url(key, {
        expiresIn,
        responseContentDisposition,
      });

      return { key, url };
    }
  ),

  listFiles: protect(
    async (files: Files, { prefix, cursor, limit }: ListFilesInput) => {
      const result = await files.list({ cursor, limit, prefix });

      return {
        cursor: result.cursor,
        items: result.items.map((item) => ({
          contentType: item.contentType,
          etag: item.etag,
          key: item.key,
          lastModified: item.lastModified,
          size: item.size,
        })),
      };
    }
  ),

  signUploadUrl: protect(
    (
      files: Files,
      { key, expiresIn, contentType, maxSize, minSize }: SignUploadUrlInput
    ) =>
      files.signedUploadUrl(key, {
        contentType,
        expiresIn,
        maxSize,
        minSize,
      })
  ),

  uploadFile: protect(
    async (
      files: Files,
      {
        key,
        content,
        encoding,
        contentType,
        cacheControl,
        metadata,
      }: UploadFileInput
    ) => {
      const body = encoding === "base64" ? base64ToBytes(content) : content;

      const result = await files.upload(key, body, {
        cacheControl,
        contentType,
        metadata,
      });

      return {
        contentType: result.contentType,
        etag: result.etag,
        key: result.key,
        lastModified: result.lastModified,
        size: result.size,
      };
    }
  ),
} as const;
