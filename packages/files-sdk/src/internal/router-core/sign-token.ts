// Stateless HMAC tokens for the upload round-trip (`presign` → direct-to-storage
// → `complete`). The token binds the server-chosen key and the size/type
// constraints so the server stays stateless between the two requests and a
// client cannot forge a key or relax a constraint. Uses Web Crypto
// (`crypto.subtle`), so it runs on Node, edge runtimes, Bun, and Deno alike.

import { isNumber } from "../is.js";

export interface TokenPayload {
  key: string;
  contentType?: string;
  maxSize?: number;
  minSize?: number;
  /**
   * The canonical non-routing query of the request that minted the token
   * (everything but `op`/`key`/`token`, sorted). A per-request `files`
   * factory picks the instance from that query, so the token is only honored
   * by the same instance it was minted for. Absent when the query was empty.
   */
  query?: string;
  /**
   * The URL path of the endpoint that minted the token. Routers mounted at
   * different paths commonly share one secret (`FILES_API_SECRET`), so the
   * token is only honored by the endpoint it was minted at — never by a
   * sibling router whose `authorize` never approved the upload.
   */
  path?: string;
  /**
   * The origin (scheme + host) of the request that minted the token. A
   * per-request `files` factory can pick the tenant's instance from the
   * host, so the token is only honored on the host it was minted on.
   */
  origin?: string;
  /**
   * `"proxy"` when presign handed the client the gateway's own proxy PUT
   * rather than a storage-signed target, so `complete` can tell
   * `onUploadComplete` how the bytes arrived. Absent = direct to storage.
   */
  via?: "proxy";
  /** Expiry, epoch milliseconds. */
  exp: number;
}

export type VerifyResult =
  | { ok: true; payload: TokenPayload }
  | { ok: false; failure: "malformed" | "signature" | "expired" };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }

  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/[=]+$/u, "");
};

const fromBase64Url = (value: string): Uint8Array => {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.codePointAt(i) ?? 0;
  }

  return bytes;
};

// Web Crypto's BufferSource excludes SharedArrayBuffer-backed views; our bytes
// never share, so assert the ArrayBuffer backing (matches the encryption plugin).
// SAFETY: every caller passes a view this module allocated itself
// (`TextEncoder#encode` or `new Uint8Array(n)`), which is always backed by a
// plain ArrayBuffer, never a SharedArrayBuffer.
const bytes = (value: Uint8Array): Uint8Array<ArrayBuffer> =>
  value as Uint8Array<ArrayBuffer>;

const importKey = (secret: string): Promise<CryptoKey> =>
  crypto.subtle.importKey(
    "raw",
    bytes(encoder.encode(secret)),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign", "verify"]
  );

export const signToken = async (
  payload: TokenPayload,
  secret: string
): Promise<string> => {
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await importKey(secret);

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    bytes(encoder.encode(body))
  );

  return `${body}.${toBase64Url(new Uint8Array(signature))}`;
};

/**
 * Verify `token`'s signature and expiry. `graceMs` extends the expiry for a
 * step that may legitimately run after it — `complete`, whose bytes can finish
 * landing after the window the upload started in.
 */
export const verifyToken = async (
  token: string,
  secret: string,
  now: number = Date.now(),
  graceMs = 0
): Promise<VerifyResult> => {
  const dot = token.indexOf(".");

  if (dot <= 0 || dot === token.length - 1) {
    return { failure: "malformed", ok: false };
  }

  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);

  let valid: boolean;

  try {
    const mac = fromBase64Url(signature);

    // `atob` reads several spellings of the same bytes (padding, whitespace,
    // spare low bits). A completed upload is remembered by its token's text,
    // so only the spelling `signToken` wrote may pass. The payload half needs
    // no check: the signature covers its text.
    if (toBase64Url(mac) !== signature) {
      return { failure: "malformed", ok: false };
    }

    const key = await importKey(secret);
    valid = await crypto.subtle.verify(
      "HMAC",
      key,
      bytes(mac),
      bytes(encoder.encode(body))
    );
  } catch {
    return { failure: "malformed", ok: false };
  }

  if (!valid) {
    return { failure: "signature", ok: false };
  }

  let payload: TokenPayload;

  try {
    // SAFETY: the HMAC over `body` verified above, so the decoded JSON is the
    // exact `TokenPayload` this module serialized in `signToken` under the same
    // secret; a forged or tampered body never reaches this line.
    payload = JSON.parse(decoder.decode(fromBase64Url(body))) as TokenPayload;
  } catch {
    return { failure: "malformed", ok: false };
  }

  if (!isNumber(payload.exp) || payload.exp + graceMs < now) {
    return { failure: "expired", ok: false };
  }

  return { ok: true, payload };
};
