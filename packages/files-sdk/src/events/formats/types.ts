// The contract every notification parser implements. A parser is a pure
// function from one delivery to zero or more raw events keyed by the *storage*
// key; the plugin then stamps `source`/`provider`, filters by bucket, and
// folds each event through the instance (prefix, plugin `event` hooks).

import type { Adapter } from "../../index.js";
import { FilesError } from "../../internal/errors.js";
import type { EventFormat, FileEvent } from "../../internal/events.js";
import { isNumber, isString } from "../../internal/is.js";
import type { JsonObject, JsonValue } from "../../internal/json.js";
import { isJsonArray, isJsonObject } from "../../internal/json.js";
import { stableHash } from "../crypto.js";

export type { EventFormat } from "../../internal/events.js";

/**
 * One delivery: a decoded JSON object (arrays arrive split into one delivery
 * per element), plus the HTTP headers when it came in as a request.
 */
export interface Delivery {
  body: JsonObject;
  headers?: Headers;
}

/** A parsed event before the plugin maps it onto the instance. */
export type RawEvent = Omit<FileEvent, "source" | "provider"> & {
  /** The bucket / container the notification is for, when the delivery says. */
  bucket?: string;
};

/** What a parser may read about the instance: the adapter, for formats whose keys depend on its config (Box's root folder, Cloudinary's resource type). */
export interface ParseContext {
  adapter: Adapter;
}

/** A webhook delivery to check against a provider signature. */
export interface SignatureCheck {
  /** The raw body, exactly as received. */
  body: string;
  headers: Headers;
  secret: string;
  /** Box's secondary signature key. */
  secondarySecret?: string;
  /** Appwrite signs the webhook URL as configured, so the verifier needs it. */
  url?: string;
  /** ms since the epoch, for timestamp freshness checks. */
  now: number;
}

export interface EventParser {
  readonly format: EventFormat;
  /** Normalize one delivery. Events the format reports that aren't a create or delete parse to nothing. */
  parse: (delivery: Delivery, context: ParseContext) => RawEvent[];
  /**
   * Check the provider's own delivery signature (`verify: { secret }`),
   * throwing `Unauthorized` when it doesn't match. Formats without one take a
   * shared `token` instead.
   */
  verifySignature?: (check: SignatureCheck) => Promise<void>;
  /**
   * A webhook handshake the format requires before it delivers (Event Grid's
   * subscription validation, the CloudEvents `OPTIONS` abuse-protection check).
   * Returns the response to send, or `undefined` for an ordinary delivery.
   */
  handshake?: (
    req: Request,
    deliveries: readonly Delivery[]
  ) => Response | undefined;
}

/** A delivery that isn't the shape the format documents. `Invalid`: redelivering it won't help. */
export const malformed = (format: EventFormat, detail: string): FilesError =>
  new FilesError(
    "Invalid",
    `files-sdk/events: not a ${format} notification (${detail})`
  );

/**
 * The text of a Google Pub/Sub message's `data`: base64 on the wire, a Buffer
 * from the Node client library. `undefined` when the message carries none.
 */
export const pubsubText = (
  data: JsonValue | Uint8Array | undefined,
  format: EventFormat
): string | undefined => {
  if (isString(data) && data !== "") {
    try {
      const bytes = Uint8Array.from(atob(data), (c) => c.codePointAt(0) ?? 0);

      return new TextDecoder().decode(bytes);
    } catch {
      throw malformed(format, "message data is not base64");
    }
  }

  if (data instanceof Uint8Array && data.byteLength > 0) {
    return new TextDecoder().decode(data);
  }

  return undefined;
};

/** A delivery whose credential or signature doesn't check out. */
export const unauthorized = (detail: string): FilesError =>
  new FilesError("Unauthorized", `files-sdk/events: ${detail}`, undefined, {
    permanent: true,
  });

/** Parse a timestamp the way providers send them (ISO 8601 or epoch ms), else `fallback`. */
export const toTime = (
  value: JsonValue | undefined,
  fallback: number
): number => {
  if (isNumber(value) && Number.isFinite(value)) {
    return value;
  }

  if (isString(value)) {
    const parsed = Date.parse(value);

    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }

  return fallback;
};

/** A size providers send as a number or a decimal string. */
export const toSize = (value: JsonValue | undefined): number | undefined => {
  if (isNumber(value) && Number.isFinite(value) && value >= 0) {
    return value;
  }

  if (isString(value) && /^\d+$/u.test(value)) {
    return Number(value);
  }

  return undefined;
};

// The record as canonical JSON (object keys sorted), so a redelivery hashes the
// same whatever order its keys arrive in.
const canonical = (value: JsonValue | undefined): string => {
  if (value === undefined) {
    return "null";
  }

  if (isJsonArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }

  if (isJsonObject(value)) {
    const fields = Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);

    return `{${fields.join(",")}}`;
  }

  return JSON.stringify(value);
};

/**
 * The part of an event id that tells one change to a key from another, for a
 * record with no id of its own: the `stamps` it carries (a sequencer, a
 * version, its own timestamp, an ETag — exactly as sent), joined, else a hash
 * of the whole record. Never the clock, which would give every redelivery a
 * new id and defeat `dedupe`.
 */
export const stampOf = (
  record: JsonValue,
  ...stamps: (JsonValue | undefined)[]
): string => {
  const parts = stamps.flatMap((stamp) =>
    (isString(stamp) && stamp !== "") || isNumber(stamp) ? [String(stamp)] : []
  );

  return parts.length > 0
    ? parts.join("#")
    : `h:${stableHash(canonical(record))}`;
};

/** An ETag without its surrounding quotes (the SDK reports them bare). */
export const bareEtag = (value: JsonValue | undefined): string | undefined => {
  if (!isString(value) || value === "") {
    return undefined;
  }

  return value.replace(/^(?:W\/)?"(?<tag>.*)"$/u, "$<tag>");
};
