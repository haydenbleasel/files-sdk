import { FilesError } from "../errors.js";

/**
 * Decode a base64 body a model or MCP client sent: standard or URL-safe,
 * padded or not, whitespace ignored. Anything else is `Invalid` with
 * `message`, so the caller can fix it — never skipped the way
 * `Buffer.from(…, "base64")` does, which stores corrupt bytes as a success.
 */
export const base64ToBytes = (
  input: string,
  message: string
): Uint8Array<ArrayBuffer> => {
  let binary: string;

  try {
    binary = atob(input.replaceAll("-", "+").replaceAll("_", "/"));
  } catch (error) {
    throw new FilesError("Invalid", message, error);
  }

  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i += 1) {
    // atob() yields one code point per byte (0-255), so the nullish coalesce
    // is a type-safety floor — it can never actually trigger inside the loop.
    bytes[i] = binary.codePointAt(i) ?? 0;
  }

  return bytes;
};
