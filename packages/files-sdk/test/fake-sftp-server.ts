// An in-memory SFTP server behind an injectable `ssh2-sftp-client`. Files are
// stored under their resolved remote paths; with the default root "." those
// equal the virtual keys.
import { Buffer } from "node:buffer";
import { Readable } from "node:stream";

import type SftpClient from "ssh2-sftp-client";

export const STABLE_MTIME = new Date("2024-01-02T03:04:05Z").getTime();

interface Entry {
  bytes: Buffer;
}

export interface FakeSftpServer {
  store: Map<string, Entry>;
  /** Paths that surface as symlinks ("l") in their parent's listing. */
  symlinks: Set<string>;
  /**
   * Directories created through `mkdir`, recorded AFTER ssh2-sftp-client's
   * `normalizeRemotePath` treatment (see `normalizeLikeSsh2`), so a `put` into
   * a directory the adapter only thinks it created fails like a real server.
   */
  dirs: Set<string>;
  connect: () => SftpClient;
}

export const sftpError = (code: number, message: string): Error =>
  Object.assign(new Error(message), { code });

const parentDir = (path: string): string => {
  const idx = path.lastIndexOf("/");

  return idx === -1 ? "" : path.slice(0, idx);
};

// Strip the "./" / "/" decoration the adapter's walk adds so the fake can match
// stored keys, which are plain relative paths.
const normalizeDir = (dir: string): string => {
  if (dir === "." || dir === "/" || dir === "") {
    return "";
  }

  let d = dir.startsWith("./") ? dir.slice(2) : dir;

  if (d.startsWith("/")) {
    d = d.slice(1);
  }

  return d.endsWith("/") ? d.slice(0, -1) : d;
};

// ssh2-sftp-client's `normalizeRemotePath` assumes any path starting with
// ".." is "../" (slices 3 chars) and any other path starting with "." is
// "./" (slices 2 chars), then prefixes the realpath of that anchor. The fake's
// realpath of the login dir is "" (keys are stored relative to it), so a
// dot-prefixed relative dir loses its first two characters exactly as it
// would on a real server.
const normalizeLikeSsh2 = (path: string): string => {
  if (path.startsWith("..")) {
    return path.slice(3);
  }

  if (path.startsWith(".")) {
    return path.slice(2);
  }

  return path;
};

const collect = async (input: unknown): Promise<Buffer> => {
  if (Buffer.isBuffer(input)) {
    return input;
  }

  const chunks: Buffer[] = [];

  for await (const chunk of input as Readable) {
    chunks.push(Buffer.from(chunk as Buffer));
  }

  return Buffer.concat(chunks);
};

export const makeFakeSftpServer = (): FakeSftpServer => {
  const store = new Map<string, Entry>();
  const symlinks = new Set<string>();
  const dirs = new Set<string>();

  const connect = () =>
    ({
      async append(input: unknown, remote: string) {
        const chunk = await collect(input);
        const existing = store.get(remote)?.bytes ?? Buffer.alloc(0);
        store.set(remote, { bytes: Buffer.concat([existing, chunk]) });

        return "ok";
      },
      createReadStream(
        remote: string,
        options?: { start?: number; end?: number }
      ) {
        const entry = store.get(remote);

        if (!entry) {
          throw sftpError(2, "No such file");
        }

        let { bytes } = entry;

        // ssh2 read streams honor inclusive start/end byte offsets.
        if (
          options &&
          (options.start !== undefined || options.end !== undefined)
        ) {
          const start = options.start ?? 0;

          const end =
            options.end === undefined ? bytes.length - 1 : options.end;

          bytes = bytes.subarray(start, end + 1);
        }

        return Readable.from(bytes);
      },
      delete(remote: string, noErrorOK?: boolean) {
        if (remote.includes("boom")) {
          // Transport failure that noErrorOK doesn't swallow.
          return Promise.reject(
            Object.assign(new Error("connection reset"), { code: "ECONNRESET" })
          );
        }

        if (!store.has(remote) && !noErrorOK) {
          return Promise.reject(sftpError(2, "No such file"));
        }

        store.delete(remote);

        return Promise.resolve("ok");
      },
      end() {
        return Promise.resolve(true);
      },
      exists(remote: string) {
        if (store.has(remote)) {
          return Promise.resolve("-" as const);
        }

        for (const key of store.keys()) {
          if (key.startsWith(`${remote}/`)) {
            return Promise.resolve("d" as const);
          }
        }

        return Promise.resolve(false as const);
      },
      get(remote: string) {
        const entry = store.get(remote);

        if (!entry) {
          return Promise.reject(sftpError(2, "No such file"));
        }

        // The real client resolves an empty file to a bare array.
        return Promise.resolve(entry.bytes.length === 0 ? [] : entry.bytes);
      },
      list(dir: string) {
        const prefix = normalizeDir(dir);
        const children = new Map<string, "-" | "d">();

        for (const key of store.keys()) {
          if (prefix && !key.startsWith(`${prefix}/`)) {
            continue;
          }

          const rest = prefix ? key.slice(prefix.length + 1) : key;
          const slash = rest.indexOf("/");
          children.set(
            slash === -1 ? rest : rest.slice(0, slash),
            slash === -1 ? "-" : "d"
          );
        }

        const entries = [...children].map(([name, type]) => ({
          modifyTime: STABLE_MTIME,
          name,
          size:
            type === "-"
              ? (store.get(prefix ? `${prefix}/${name}` : name)?.bytes.length ??
                0)
              : 0,
          type,
        }));

        for (const link of symlinks) {
          if (parentDir(link) === prefix) {
            const name = link.slice(prefix ? prefix.length + 1 : 0);
            entries.push({
              modifyTime: STABLE_MTIME,
              name,
              size: 0,
              type: "l" as never,
            });
          }
        }

        return Promise.resolve(entries);
      },
      mkdir(dir: string, _recursive?: boolean) {
        // Model the server-side resolution: the ssh2 slice first, then the
        // "./" / "/" anchors collapse onto the login dir like the rest of the
        // fake, so a correctly anchored "./x" and an absolute "/x" both land
        // where a later put resolves them.
        const target = normalizeDir(normalizeLikeSsh2(dir));
        let acc = "";

        for (const segment of target.split("/")) {
          acc = acc ? `${acc}/${segment}` : segment;
          dirs.add(acc);
        }

        return Promise.resolve("ok");
      },
      async put(input: unknown, remote: string) {
        const parent = normalizeDir(parentDir(remote));

        if (parent && !dirs.has(parent)) {
          throw sftpError(2, "No such file");
        }

        if (Array.isArray(input)) {
          // The real client opens (and truncates) the target, then treats any
          // non-Buffer as a stream.
          store.set(remote, { bytes: Buffer.alloc(0) });
          throw new TypeError("rdr.on is not a function");
        }

        store.set(remote, { bytes: await collect(input) });

        return "ok";
      },
      rename(from: string, to: string) {
        const entry = store.get(from);

        if (!entry) {
          return Promise.reject(sftpError(2, "No such file"));
        }

        // Base SFTP v3 rename (OpenSSH): an existing target is refused.
        if (store.has(to)) {
          return Promise.reject(sftpError(4, "Failure"));
        }

        store.set(to, entry);
        store.delete(from);

        return Promise.resolve("ok");
      },
      stat(remote: string) {
        const entry = store.get(remote);

        if (!entry) {
          return Promise.reject(sftpError(2, "No such file"));
        }

        return Promise.resolve({
          isDirectory: false,
          isFile: true,
          modifyTime: STABLE_MTIME,
          size: entry.bytes.length,
        });
      },
    }) as unknown as SftpClient;

  return { connect, dirs, store, symlinks };
};
