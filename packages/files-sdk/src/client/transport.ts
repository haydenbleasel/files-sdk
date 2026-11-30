// The single seam that touches the browser upload primitives. `xhrTransport`
// uses `XMLHttpRequest` because it is the only API that reports *upload*
// progress (`upload.onprogress`); `fetchTransport` is the no-XHR fallback (it
// loses progress, emitting start/finish). Both drive a presigned PUT (raw body)
// or POST (FormData with `fields` in order, then `file` last — the S3 rule), and
// the through-endpoint upload path which returns a JSON body.

import { FilesError } from "../internal/errors.js";
import { abortError } from "../internal/retry.js";
import type { NativeFileRef } from "./types.js";
import { isNativeFileRef } from "./types.js";

export type SendBody = Blob | Uint8Array<ArrayBuffer> | NativeFileRef;

export interface SendRequest {
  url: string;
  method: "PUT" | "POST";
  headers?: Record<string, string>;
  /** Presigned-POST form fields, appended in order before the file. */
  fields?: Record<string, string>;
  /**
   * `Uint8Array` appears only on runtimes whose `Blob` cannot wrap raw bytes
   * (React Native); both XHR and fetch accept it as a request body directly.
   * A `NativeFileRef` appears only on the presigned-POST path in React
   * Native, whose `FormData` streams the descriptor from disk.
   */
  body: SendBody | null;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
}

export interface SendResult {
  status: number;
  text: string;
}

export type Transport = (req: SendRequest) => Promise<SendResult>;

const bodySize = (body: SendBody): number => {
  if (body instanceof Blob) {
    return body.size;
  }

  return isNativeFileRef(body) ? (body.size ?? 0) : body.byteLength;
};

// The multipart `file` part: Blobs pass through; a NativeFileRef is handed to
// FormData untouched (React Native streams it from disk — the cast covers the
// web type, where refs never appear); raw bytes get wrapped — they only exist
// on runtimes whose Blob rejects byte parts (React Native), where the wrap
// throws, accurately.
const asFilePart = (body: SendBody): Blob => {
  if (body instanceof Blob || isNativeFileRef(body)) {
    // SAFETY: a NativeFileRef only reaches this branch in React Native, whose
    // FormData accepts the `{ uri, name, type }` descriptor where the web
    // typings demand a Blob; on the web `body` is a real Blob here.
    return body as Blob;
  }

  return new Blob([body]);
};

// A raw (non-multipart) request body. A NativeFileRef here is a client bug —
// `files-client` resolves refs to Blobs for every non-POST-fields path.
const asRawBody = (
  body: SendBody | null
): Blob | Uint8Array<ArrayBuffer> | null => {
  if (isNativeFileRef(body)) {
    throw new FilesError(
      "Invalid",
      "a NativeFileRef body requires a presigned-POST target; resolve it to a Blob first"
    );
  }

  return body;
};

const buildBody = (req: SendRequest): XMLHttpRequestBodyInit | null => {
  if (req.method === "POST" && req.fields) {
    const form = new FormData();

    for (const [key, value] of Object.entries(req.fields)) {
      form.append(key, value);
    }

    if (req.body) {
      form.append("file", asFilePart(req.body));
    }

    return form;
  }

  return asRawBody(req.body);
};

export const xhrTransport: Transport = (req) =>
  // oxlint-disable-next-line promise/avoid-new -- XHR is a callback API.
  new Promise<SendResult>((resolve, reject) => {
    // `xhr.abort()` before `send()` fires no `abort` event (the request is
    // still OPENED), so an already-aborted signal must settle here or the
    // promise would hang forever.
    if (req.signal?.aborted) {
      reject(abortError(req.signal.reason));

      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open(req.method, req.url, true);

    // A presigned POST sets Content-Type via the multipart boundary; only set
    // explicit headers for the PUT / through-endpoint paths.
    if (req.headers && !(req.method === "POST" && req.fields)) {
      for (const [key, value] of Object.entries(req.headers)) {
        xhr.setRequestHeader(key, value);
      }
    }

    if (req.onProgress) {
      xhr.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable) {
          req.onProgress?.(event.loaded, event.total);
        }
      });
    }

    // Detached once the request settles, so a long-lived signal shared across
    // many uploads doesn't keep every finished XHR (and its response) alive.
    const onAbort = () => xhr.abort();
    const detach = () => req.signal?.removeEventListener("abort", onAbort);
    xhr.addEventListener("load", () => {
      detach();
      resolve({ status: xhr.status, text: xhr.responseText });
    });
    xhr.addEventListener("error", () => {
      detach();
      reject(new FilesError("Provider", "network error during upload"));
    });
    xhr.addEventListener("abort", () => {
      detach();
      reject(abortError(req.signal?.reason));
    });

    req.signal?.addEventListener("abort", onAbort, { once: true });
    xhr.send(buildBody(req));
  });

export const fetchTransport =
  (fetchImpl: typeof fetch): Transport =>
  async (req) => {
    const total = req.body ? bodySize(req.body) : 0;
    req.onProgress?.(0, total);
    let body: BodyInit | null;

    if (req.method === "POST" && req.fields) {
      const form = new FormData();

      for (const [key, value] of Object.entries(req.fields)) {
        form.append(key, value);
      }

      if (req.body) {
        form.append("file", asFilePart(req.body));
      }

      body = form;
    } else {
      body = asRawBody(req.body);
    }

    try {
      const res = await fetchImpl(req.url, {
        body,
        headers: req.method === "POST" && req.fields ? undefined : req.headers,
        method: req.method,
        signal: req.signal,
      });

      req.onProgress?.(total, total);

      return { status: res.status, text: await res.text() };
    } catch (error) {
      // Settle like the XHR transport: a cancelled request is an `aborted`
      // FilesError, anything else (a CORS block, a dropped connection) a
      // network error — never the runtime's raw `TypeError`/`AbortError`.
      throw req.signal?.aborted
        ? abortError(req.signal.reason)
        : new FilesError("Provider", "network error during upload", error);
    }
  };

/** Default transport: XHR when available (real progress), else fetch. */
export const defaultTransport = (fetchImpl: typeof fetch): Transport =>
  typeof XMLHttpRequest === "undefined"
    ? fetchTransport(fetchImpl)
    : xhrTransport;
