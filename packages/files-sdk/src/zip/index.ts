/* oxlint-disable no-bitwise -- reading the ZIP format is bit-packed: record flags and CRC-32 verification are defined in terms of bit operations. */
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";

import type { Files, FilesPlugin, UploadResult } from "../index.js";
import { FilesError } from "../internal/errors.js";
import { assertLimits } from "../internal/limits.js";
import { inferTypeFromName } from "../internal/mime.js";

/**
 * Which objects to put in an archive: an explicit array of keys, or every key
 * under a `prefix` (resolved with `listAll`, so it spans pages). An omitted
 * `prefix` selects the whole bucket.
 */
export type ZipSelection = readonly string[] | { prefix?: string };

// `Array.isArray` alone does not narrow a `readonly string[]` union member.
const isKeyList = (selection: ZipSelection): selection is readonly string[] =>
  Array.isArray(selection);

/**
 * How entry bodies are stored in the archive. `"deflate"` (the default)
 * compresses each entry; `"store"` writes the bytes verbatim — the right
 * choice when the sources are already compressed (JPEG, video, encrypted
 * blobs), where deflate only burns CPU.
 */
export type ZipMethod = "deflate" | "store";

export interface ZipOptions {
  /** How to store entry bodies. Defaults to `"deflate"`. See {@link ZipMethod}. */
  method?: ZipMethod;
  /**
   * Derive an entry's path inside the archive from its key. Defaults to the
   * key itself, so the archive mirrors the bucket layout. Use it to strip a
   * prefix (`(key) => key.slice("exports/".length)`) or to flatten folders.
   * Two keys mapping to the same name throw rather than silently producing an
   * ambiguous archive.
   */
  name?: (key: string) => string;
}

export interface UnzipOptions {
  /**
   * Key prefix the extracted entries are uploaded under (a trailing `/` is
   * added when missing). Defaults to `""` — entry paths become keys verbatim.
   */
  into?: string;
  /**
   * Keep only the entries this returns `true` for. Receives the entry's path
   * as recorded in the archive (before `into` is prepended).
   */
  filter?: (name: string) => boolean;
  /**
   * Refuse an archive whose central directory lists more entries than this
   * (directory entries included), before extracting anything. Defaults to
   * `10_000`.
   */
  maxEntries?: number;
  /**
   * Refuse any entry whose declared uncompressed size exceeds this many bytes.
   * Inflation is also capped at the declared size, so an entry can't expand
   * past it. Defaults to 512 MiB.
   */
  maxEntrySize?: number;
  /**
   * Refuse the archive once the running total of declared uncompressed sizes
   * exceeds this many bytes. Checked entry by entry as extraction proceeds, so
   * entries uploaded before the limit is reached stay uploaded. Defaults to
   * 1 GiB.
   */
  maxTotalSize?: number;
}

/**
 * The methods {@link zip} grafts onto a {@link Files} instance. A `type`
 * rather than an `interface` so it satisfies the `Record<string, unknown>`
 * constraint on {@link FilesPlugin}'s extension parameter — an interface has no
 * implicit index signature and wouldn't be assignable.
 */
// oxlint-disable-next-line typescript/consistent-type-definitions -- must be a type alias for the Record<string, unknown> constraint above.
export type ZipApi = {
  /**
   * Stream many stored objects as one ZIP archive. Entries are downloaded and
   * written one at a time as the consumer reads, so memory stays flat no
   * matter how many keys are selected — pipe it straight into a `Response`.
   * Selection and download failures surface as errors on the stream;
   * cancelling it stops the remaining work.
   */
  zip: (
    selection: ZipSelection,
    options?: ZipOptions
  ) => ReadableStream<Uint8Array>;
  /** Build the same archive and store it back at `key` (`application/zip`). */
  zipTo: (
    key: string,
    selection: ZipSelection,
    options?: ZipOptions
  ) => Promise<UploadResult>;
  /**
   * Extract a stored ZIP archive into individual objects: each file entry is
   * uploaded under {@link UnzipOptions.into} + its archive path, with a
   * content type inferred from its extension. Directory entries are skipped.
   * Returns one {@link UploadResult} per extracted entry, in archive order.
   */
  unzip: (key: string, options?: UnzipOptions) => Promise<UploadResult[]>;
};

/** ZIP record signatures the reader recognizes (little-endian on the wire). */
const SIG_LOCAL = 0x04_03_4b_50;
const SIG_CENTRAL = 0x02_01_4b_50;
const SIG_EOCD = 0x06_05_4b_50;

/** Fixed record sizes, before the variable-length name/extra/comment fields. */
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_RECORD_SIZE = 46;
const EOCD_SIZE = 22;

/** Bit 0 on a read entry means it's encrypted — we fail closed on those. */
const FLAG_ENCRYPTED = 0x00_01;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

/**
 * The classic format's hard limits. Crossing any of them requires ZIP64
 * records, which fflate's writer doesn't emit (it would silently truncate the
 * 32-bit fields) and this plugin's reader deliberately refuses — see the
 * {@link zip} docs.
 */
const MAX_UINT16 = 0xff_ff;
const MAX_UINT32 = 0xff_ff_ff_ff;
const DEFAULT_UNZIP_MAX_ENTRIES = 10_000;
const DEFAULT_UNZIP_MAX_ENTRY_SIZE = 512 * 1024 * 1024;
const DEFAULT_UNZIP_MAX_TOTAL_SIZE = 1024 * 1024 * 1024;

const ENCODER = new TextEncoder();

/** Strict: malformed UTF-8 throws instead of decoding to U+FFFD. */
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** General-purpose bit 11: the entry's name (and comment) are UTF-8. */
const FLAG_UTF8 = 0x08_00;

/** Info-ZIP Unicode Path extra field: a UTF-8 name beside a legacy one. */
const EXTRA_UNICODE_PATH = 0x70_75;

/**
 * Code page 437 — the ZIP spec's encoding for names without the UTF-8 flag —
 * bytes 0x80–0xFF in order (0x00–0x7F are ASCII). Every code point is in the
 * BMP, so the string indexes one character per byte.
 */
const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00A0";

const decodeCp437 = (bytes: Uint8Array): string => {
  let out = "";

  for (const byte of bytes) {
    out +=
      byte < 0x80 ? String.fromCodePoint(byte) : CP437_HIGH.charAt(byte - 0x80);
  }

  return out;
};

/**
 * Throw when a size or offset no longer fits the classic 32-bit fields.
 * `>=`, not `>`: `0xFFFFFFFF` itself is the ZIP64 sentinel value, which this
 * plugin's own reader (and any ZIP64-aware tool) treats as "the real value
 * lives in a ZIP64 extra field" — writing it verbatim would produce an
 * archive that can't be read back.
 */
const assertFits = (value: number, what: string): void => {
  if (value >= MAX_UINT32) {
    throw new FilesError(
      "Unsupported",
      `zip: ${what} exceeds 4 GiB, which needs ZIP64 — unsupported by this plugin`
    );
  }
};

/**
 * The standard CRC-32 (IEEE 802.3) lookup table, kept for *reading*: fflate's
 * unzip does not verify CRCs (or reject encrypted entries), and this plugin
 * promises extraction fails closed on tampered data, so verification stays
 * hand-rolled here.
 */
const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);

  for (let i = 0; i < table.length; i += 1) {
    let crc = i;

    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? 0xed_b8_83_20 ^ (crc >>> 1) : crc >>> 1;
    }

    table[i] = crc;
  }

  return table;
})();

/** CRC-32 of `bytes`, as the value ZIP records store. */
const crc32 = (bytes: Uint8Array): number => {
  let crc = MAX_UINT32;

  // oxlint-disable-next-line typescript/prefer-for-of -- `for...of` over a typed array takes about three times as long here, and this runs on every byte extracted
  for (let i = 0; i < bytes.length; i += 1) {
    // SAFETY: `i` stays below `bytes.length`.
    const byte = bytes[i] as number;
    // SAFETY: the index is masked to 0..255 and the table has 256 entries.
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }

  // oxlint-disable-next-line unicorn/prefer-math-trunc -- `>>> 0` reinterprets the signed 32-bit CRC as the unsigned value ZIP stores; Math.trunc would keep it negative.
  return (crc ^ MAX_UINT32) >>> 0;
};

/**
 * fflate packs timestamps into MS-DOS fields and throws outside its supported
 * 1980–2099 window (in local time); clamp with a day's margin on each side so
 * no timezone can push a boundary value back out of range. ZIP timestamps
 * start at 1980, so anything earlier (or missing) clamps up anyway.
 */
const DOS_EPOCH = Date.UTC(1980, 0, 2);
const DOS_MAX = Date.UTC(2099, 11, 30);

const clampDosTime = (epochMs: number | undefined): number =>
  Math.min(Math.max(epochMs ?? DOS_EPOCH, DOS_EPOCH), DOS_MAX);

/**
 * Reject entry paths that wouldn't round-trip as sane object keys — empty
 * names, absolute paths, backslashes, `.` / `..` segments (the classic
 * zip-slip escape, which on extraction would climb out of the `into` prefix),
 * and names too long for the format's 16-bit length field. Used on both
 * sides: writing fails before producing a hostile archive, extraction fails
 * before acting on one.
 */
const assertSafeEntryName = (name: string, byteLength: number): void => {
  const reject = (why: string): never => {
    throw new FilesError("Invalid", `zip: entry name "${name}" ${why}`);
  };

  if (byteLength > MAX_UINT16) {
    reject("is longer than the ZIP format's 65535-byte limit");
  }

  if (name.includes("\\")) {
    reject("contains a backslash — use forward slashes");
  }

  for (const segment of name.split("/")) {
    if (segment === "") {
      reject("has an empty path segment (leading, trailing, or double slash)");
    }

    if (segment === "." || segment === "..") {
      reject('has a "." or ".." path segment');
    }
  }
};

interface ResolvedEntry {
  key: string;
  name: string;
}

/**
 * Turn a {@link ZipSelection} into the ordered, validated entry list — keys
 * paired with their archive paths, duplicates and unsafe names rejected,
 * count checked against the format's 16-bit entry limit.
 */
const resolveEntries = async (
  files: Files,
  selection: ZipSelection,
  nameOf: (key: string) => string
): Promise<ResolvedEntry[]> => {
  const keys: string[] = [];

  if (isKeyList(selection)) {
    keys.push(...selection);
  } else {
    for await (const file of files.listAll({ prefix: selection.prefix })) {
      // An empty object whose key ends in "/" is how the S3 console and other
      // tools make a folder. It isn't a file, and no entry can have its name.
      if (!(file.size === 0 && file.key.endsWith("/"))) {
        keys.push(file.key);
      }
    }
  }

  // `>=`, not `>`: an entry count of exactly 0xFFFF is the ZIP64 sentinel,
  // which readers (including this plugin's own unzip) treat as "the real
  // count lives in a ZIP64 record".
  if (keys.length >= MAX_UINT16) {
    throw new FilesError(
      "Unsupported",
      `zip: ${keys.length} entries reach the ZIP format's limit of 65535 — ZIP64 is unsupported by this plugin`
    );
  }

  const seen = new Set<string>();

  return keys.map((key) => {
    const name = nameOf(key);
    assertSafeEntryName(name, ENCODER.encode(name).byteLength);

    if (seen.has(name)) {
      throw new FilesError(
        "Invalid",
        `zip: two keys map to the same entry name "${name}" — disambiguate via the name option`
      );
    }

    seen.add(name);

    return { key, name };
  });
};

/**
 * The archive itself, one chunk at a time. Record assembly (local headers,
 * data descriptors, the central directory, CRC accounting) is fflate's
 * streaming {@link Zip} writer; this generator drives it entry by entry,
 * downloading each body lazily so an unconsumed or cancelled stream does no
 * further work, and guards the classic format's 32-bit limits that fflate
 * would silently truncate past.
 *
 * @yields {Uint8Array} the archive's bytes, record by record.
 */
const zipChunks = async function* zipChunks(
  files: Files,
  selection: ZipSelection,
  options: ZipOptions
): AsyncGenerator<Uint8Array, void> {
  const entries = await resolveEntries(
    files,
    selection,
    options.name ?? ((key) => key)
  );

  const deflate = options.method !== "store";
  // fflate pushes finished records through this callback synchronously as
  // bytes are fed in; they queue here and the generator yields them out. It
  // reports an error only for misuse this generator rules out — an entry name
  // over 65535 bytes (`assertSafeEntryName` rejects it first) or a write after
  // `end()` — so every call carries a chunk.
  const queue: Uint8Array[] = [];
  let written = 0;

  const archive = new Zip((_error, chunk) => {
    queue.push(chunk);
    written += chunk.byteLength;
  });

  const drain = function* drain(): Generator<Uint8Array, void> {
    while (queue.length > 0) {
      // SAFETY: the loop guard just checked the queue is non-empty.
      yield queue.shift() as Uint8Array;
    }
  };

  // oxlint-disable-next-line eslint/no-unreachable-loop -- streams every entry in turn; the generator body's inner loop confuses the rule's CFG
  for (const entry of entries) {
    // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- archive is streamed record by record, one entry in flight at a time.
    const file = await files.download(entry.key, { as: "stream" });

    const writer = deflate
      ? new ZipDeflate(entry.name)
      : new ZipPassThrough(entry.name);

    writer.mtime = clampDosTime(file.lastModified);
    archive.add(writer);

    let size = 0;
    const reader = file.stream().getReader();
    let drained = false;

    try {
      // Fail before streaming gigabytes that can't be represented anyway.
      assertFits(file.size, `entry "${entry.key}"`);

      for (;;) {
        // eslint-disable-next-line no-await-in-loop -- single body reader; chunks arrive sequentially.
        const { done, value } = await reader.read();

        if (done) {
          drained = true;
          break;
        }

        size += value.byteLength;
        assertFits(size, `entry "${entry.key}"`);
        writer.push(value, false);
        // `written` includes this entry's compressed bytes so far — catch an
        // overflowing archive before a wrapped 32-bit field is ever emitted.
        assertFits(written, `entry "${entry.key}" (compressed)`);
        yield* drain();
      }
    } finally {
      // A consumer that cancels early lands here, as does a failure; release
      // the source so the underlying download stops too.
      if (!drained) {
        // eslint-disable-next-line no-await-in-loop -- release this entry's source before advancing the archive.
        await reader.cancel();
      }
    }

    writer.push(new Uint8Array(0), true);
    yield* drain();
  }

  // `written` now equals the central directory's start offset, the last value
  // that must fit a classic 32-bit field.
  assertFits(written, "the archive");
  archive.end();
  yield* drain();
};

/**
 * Expose the chunk generator as a cancellable byte stream. `highWaterMark: 0`
 * so the stream never pulls ahead of its consumer: nothing is listed or
 * downloaded until the first read, as the {@link ZipApi.zip} docs promise.
 */
const streamFrom = (
  chunks: AsyncGenerator<Uint8Array, void>
): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>(
    {
      async cancel() {
        await chunks.return();
      },
      async pull(controller) {
        const { done, value } = await chunks.next();

        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      },
    },
    { highWaterMark: 0 }
  );

/** What the central directory says about one entry of an archive being read. */
interface ParsedEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

const corrupt = (key: string, why: string, cause?: unknown): FilesError =>
  new FilesError(
    "Invalid",
    `zip: "${key}" is not a valid ZIP archive (${why})`,
    cause
  );

const zip64Unsupported = (key: string): FilesError =>
  new FilesError(
    "Unsupported",
    `zip: "${key}" is a ZIP64 archive, which is unsupported by this plugin`
  );

/**
 * The UTF-8 name an Info-ZIP Unicode Path extra field (0x7075) records, or
 * `undefined` when there is none. The field only counts while its CRC-32 of the
 * legacy name still matches: a mismatch means a tool unaware of the field
 * renamed the entry since, so the header's name is the current one. A
 * malformed extra block just ends the scan — the field is optional.
 */
const unicodePathName = (
  extra: Uint8Array,
  rawName: Uint8Array
): Uint8Array | undefined => {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  let at = 0;

  while (at + 4 <= extra.byteLength) {
    const id = view.getUint16(at, true);
    const end = at + 4 + view.getUint16(at + 2, true);

    if (end > extra.byteLength) {
      return;
    }

    // Version 1 (one byte), the legacy name's CRC-32, then the UTF-8 name.
    if (
      id === EXTRA_UNICODE_PATH &&
      end - at >= 9 &&
      extra[at + 4] === 1 &&
      view.getUint32(at + 5, true) === crc32(rawName)
    ) {
      return extra.subarray(at + 9, end);
    }

    at = end;
  }
};

/**
 * Decode an entry name. A Unicode Path field, or the UTF-8 flag (bit 11),
 * means UTF-8, decoded strictly — bytes that aren't valid UTF-8 there are a
 * corrupt record, not something to paper over with U+FFFD. Without either, the
 * spec says CP437 (what Windows Explorer and older tools write), but plenty of
 * tools write UTF-8 without setting the flag; a CP437 name with high bytes is
 * almost never also well-formed multi-byte UTF-8, so a name that decodes as
 * UTF-8 is taken as UTF-8 and anything else as CP437. Both decodings map
 * distinct bytes to distinct names, so two entries never collide by decoding.
 */
const decodeEntryName = (
  rawName: Uint8Array,
  flags: number,
  extra: Uint8Array,
  key: string
): string => {
  const unicode = unicodePathName(extra, rawName);
  const declared = unicode ?? ((flags & FLAG_UTF8) === 0 ? undefined : rawName);

  if (declared !== undefined) {
    try {
      return UTF8_DECODER.decode(declared);
    } catch (error) {
      throw corrupt(
        key,
        "an entry name marked UTF-8 is not valid UTF-8",
        error
      );
    }
  }

  try {
    return UTF8_DECODER.decode(rawName);
  } catch {
    return decodeCp437(rawName);
  }
};

/**
 * Read an archive's central directory — the authoritative entry index every
 * mainstream ZIP tool reads, which also makes data descriptors and trailing
 * garbage irrelevant. Fails closed on ZIP64 markers, encrypted entries, and
 * structural corruption.
 */
const parseCentralDirectory = (
  bytes: Uint8Array,
  key: string
): ParsedEntry[] => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end record sits at the very tail, behind an up-to-64KiB comment; scan
  // backwards for its signature. The comment can hold those four bytes too, so
  // the record whose comment ends the file wins. Without one (bytes follow the
  // archive, or its comment was cut short), it's the last signature.
  let eocd = -1;
  const floor = Math.max(0, bytes.byteLength - EOCD_SIZE - MAX_UINT16);

  for (let i = bytes.byteLength - EOCD_SIZE; i >= floor; i -= 1) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      if (i + EOCD_SIZE + view.getUint16(i + 20, true) === bytes.byteLength) {
        eocd = i;
        break;
      }

      eocd = Math.max(eocd, i);
    }
  }

  if (eocd === -1) {
    throw corrupt(key, "no end-of-central-directory record");
  }

  const count = view.getUint16(eocd + 10, true);
  const directoryOffset = view.getUint32(eocd + 16, true);

  if (count === MAX_UINT16 || directoryOffset === MAX_UINT32) {
    throw zip64Unsupported(key);
  }

  const entries: ParsedEntry[] = [];
  let at = directoryOffset;

  for (let i = 0; i < count; i += 1) {
    if (
      at + CENTRAL_RECORD_SIZE > eocd ||
      view.getUint32(at, true) !== SIG_CENTRAL
    ) {
      throw corrupt(key, "truncated central directory");
    }

    const flags = view.getUint16(at + 8, true);

    if ((flags & FLAG_ENCRYPTED) !== 0) {
      throw new FilesError(
        "Unsupported",
        `zip: "${key}" contains encrypted entries, which are unsupported`
      );
    }

    const compressedSize = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);

    if (compressedSize === MAX_UINT32 || size === MAX_UINT32) {
      throw zip64Unsupported(key);
    }

    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const nameStart = at + CENTRAL_RECORD_SIZE;
    entries.push({
      compressedSize,
      crc: view.getUint32(at + 16, true),
      localOffset: view.getUint32(at + 42, true),
      method: view.getUint16(at + 10, true),
      name: decodeEntryName(
        bytes.subarray(nameStart, nameStart + nameLength),
        flags,
        bytes.subarray(
          nameStart + nameLength,
          nameStart + nameLength + extraLength
        ),
        key
      ),
      size,
    });
    at += CENTRAL_RECORD_SIZE + nameLength + extraLength + commentLength;
  }

  return entries;
};

const collectLimited = async (
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  key: string,
  name: string
): Promise<Uint8Array> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- single stream reader; chunks arrive sequentially.
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    if (value) {
      total += value.byteLength;

      if (total > maxBytes) {
        // eslint-disable-next-line no-await-in-loop -- cancel the source once the size limit is exceeded.
        await reader.cancel();
        // `maxBytes` is the entry's declared size (already checked against
        // `maxEntrySize`), so overrunning it means the archive lied about the
        // entry — a corrupt or hostile record, not a configured limit.
        throw corrupt(key, `entry "${name}" inflates past its declared size`);
      }

      chunks.push(value);
    }
  }

  const out = new Uint8Array(total);
  let at = 0;

  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }

  return out;
};

/** Inflate a raw-deflate buffer via the platform {@link DecompressionStream}. */
const inflate = async (
  data: Uint8Array<ArrayBuffer>,
  maxBytes: number,
  key: string,
  name: string
): Promise<Uint8Array> => {
  const transform = new DecompressionStream("deflate-raw");
  const collected = collectLimited(transform.readable, maxBytes, key, name);
  const writer = transform.writable.getWriter();

  // Feed and drain concurrently (backpressure can deadlock otherwise), and
  // join via Promise.all so a corrupt-input failure on either side never
  // becomes an unhandled rejection.
  const pump = (async () => {
    await writer.write(data);
    await writer.close();
  })();

  const [result] = await Promise.all([collected, pump]);

  return result;
};

/** Locate and decode one entry's bytes, then verify them against the index. */
const extractEntry = async (
  bytes: Uint8Array<ArrayBuffer>,
  entry: ParsedEntry,
  key: string,
  maxEntrySize: number
): Promise<Uint8Array> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The central record points at the local header, whose own variable-length
  // fields (which may differ from the central copy) position the data.
  const local = entry.localOffset;

  if (
    local + LOCAL_HEADER_SIZE > bytes.byteLength ||
    view.getUint32(local, true) !== SIG_LOCAL
  ) {
    throw corrupt(key, `bad local header for "${entry.name}"`);
  }

  const start =
    local +
    LOCAL_HEADER_SIZE +
    view.getUint16(local + 26, true) +
    view.getUint16(local + 28, true);

  if (start + entry.compressedSize > bytes.byteLength) {
    throw corrupt(key, `truncated data for "${entry.name}"`);
  }

  const data = bytes.subarray(start, start + entry.compressedSize);

  if (entry.size > maxEntrySize) {
    throw new FilesError(
      "Invalid",
      `zip: entry "${entry.name}" in "${key}" exceeds the configured unzip size limit`
    );
  }

  let out: Uint8Array;

  if (entry.method === METHOD_STORE) {
    out = data;
  } else if (entry.method === METHOD_DEFLATE) {
    try {
      out = await inflate(data, entry.size, key, entry.name);
    } catch (error) {
      if (error instanceof FilesError) {
        throw error;
      }

      throw corrupt(key, `entry "${entry.name}" failed to inflate`, error);
    }
  } else {
    throw new FilesError(
      "Unsupported",
      `zip: entry "${entry.name}" in "${key}" uses unsupported compression method ${entry.method}`
    );
  }

  if (out.byteLength !== entry.size || crc32(out) !== entry.crc) {
    throw corrupt(key, `entry "${entry.name}" failed its CRC/size check`);
  }

  return out;
};

/**
 * Bundle stored objects into ZIP archives — and back out of them — entirely
 * through the instance. An `extend`-only (Tier C) plugin: it intercepts
 * nothing, it adds three methods. `files.zip(selection)` streams many keys as
 * one standard ZIP (record assembly and deflate via `fflate`);
 * `files.zipTo(key, selection)` stores that archive back as an object;
 * `files.unzip(key)` extracts an archive's entries into individual objects.
 *
 * Everything goes through the fully-wrapped instance, so it composes with the
 * rest of the pipeline: with `encryption()` installed, zipped entries are
 * read as plaintext and an archive stored via `zipTo` is encrypted at rest.
 * Array position therefore doesn't matter — there's no `wrap` to order.
 *
 * Trade-offs, by design:
 * - **No ZIP64.** Archives are classic ZIP: at most 65534 entries (65535 is
 *   the ZIP64 marker) and under 4 GiB per entry / per archive, failing closed
 *   (never silently corrupting) when a limit is crossed. Reading a ZIP64
 *   archive throws too.
 * - **`zip()` streams; `unzip()` buffers.** Writing needs only one entry in
 *   flight at a time, so archives of many objects stream with flat memory.
 *   Reading needs the central directory at the end of the file, so `unzip`
 *   downloads the whole archive into memory first.
 * - **Extraction verifies, rather than trusts.** Entry names are validated on
 *   both sides — writing rejects duplicate names, `..` segments, backslashes,
 *   and absolute paths; extraction rejects the same (zip-slip) — and every
 *   extracted entry is checked against its recorded CRC-32 and size, with
 *   encrypted entries and unknown compression methods refused rather than
 *   guessed at. This is why reading stays hand-rolled: `fflate` writes
 *   archives here, but its extractor performs none of these checks.
 * - **`store` is for already-compressed sources.** The default `deflate`
 *   shrinks text well, but JPEGs, videos, and `encryption()`-at-rest objects
 *   read back as high-entropy bytes — pass `method: "store"` to skip the
 *   wasted CPU.
 *
 * @example
 * ```ts
 * import { createFiles } from "files-sdk";
 * import { s3 } from "files-sdk/s3";
 * import { zip } from "files-sdk/zip";
 *
 * const files = createFiles({
 *   adapter: s3({ bucket: "uploads" }),
 *   plugins: [zip()],
 * });
 *
 * // Stream a folder as a download:
 * return new Response(files.zip({ prefix: "reports/2026/" }), {
 *   headers: { "Content-Disposition": 'attachment; filename="reports.zip"' },
 * });
 *
 * // Or store an archive, and unpack one:
 * await files.zipTo("exports/all.zip", ["a.csv", "b.csv"]);
 * await files.unzip("incoming/batch.zip", { into: "imported/" });
 * ```
 */
export const zip = (): FilesPlugin<ZipApi> => ({
  extend: (files) => {
    const create = (
      selection: ZipSelection,
      options: ZipOptions = {}
    ): ReadableStream<Uint8Array> =>
      streamFrom(zipChunks(files, selection, options));

    return {
      unzip: async (key, options = {}) => {
        const maxEntries = options.maxEntries ?? DEFAULT_UNZIP_MAX_ENTRIES;

        const maxEntrySize =
          options.maxEntrySize ?? DEFAULT_UNZIP_MAX_ENTRY_SIZE;

        const maxTotalSize =
          options.maxTotalSize ?? DEFAULT_UNZIP_MAX_TOTAL_SIZE;

        assertLimits("zip", { maxEntries, maxEntrySize, maxTotalSize });
        const file = await files.download(key);
        const bytes = new Uint8Array(await file.arrayBuffer());

        let into = options.into ?? "";

        if (into !== "" && !into.endsWith("/")) {
          into += "/";
        }

        const entries = parseCentralDirectory(bytes, key);

        if (entries.length > maxEntries) {
          throw new FilesError(
            "Invalid",
            `zip: "${key}" has ${entries.length} entries, exceeding the configured unzip entry limit`
          );
        }

        const results: UploadResult[] = [];
        const seen = new Set<string>();
        let totalSize = 0;

        // oxlint-disable-next-line sonarjs/too-many-break-or-continue-in-loop -- the guard-continues (skip dir entries, skip filtered names) are the clearest form of this extract loop.
        for (const entry of entries) {
          // A trailing slash marks a directory entry — nothing to store.
          if (entry.name.endsWith("/")) {
            continue;
          }

          if (options.filter && !options.filter(entry.name)) {
            continue;
          }

          assertSafeEntryName(
            entry.name,
            ENCODER.encode(entry.name).byteLength
          );

          // Two records with one path are ambiguous — which copy a tool shows
          // depends on how it reads the archive — and extracting both would
          // silently overwrite the first with the second. Fail closed, the
          // same rule `zip()` applies when writing.
          if (seen.has(entry.name)) {
            throw new FilesError(
              "Invalid",
              `zip: "${key}" has more than one entry named "${entry.name}"`
            );
          }

          seen.add(entry.name);
          totalSize += entry.size;

          if (totalSize > maxTotalSize) {
            throw new FilesError(
              "Invalid",
              `zip: "${key}" exceeds the configured unzip total size limit`
            );
          }

          // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- decompress entries one at a time to bound memory; running total-size guard is order-sensitive.
          const data = await extractEntry(bytes, entry, key, maxEntrySize);
          results.push(
            // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- upload each extracted entry in order after its size is accounted.
            await files.upload(into + entry.name, data, {
              contentType: inferTypeFromName(entry.name),
            })
          );
        }

        return results;
      },
      zip: create,
      zipTo: (key, selection, options) =>
        files.upload(key, create(selection, options), {
          contentType: "application/zip",
        }),
    };
  },
  name: "zip",
});
