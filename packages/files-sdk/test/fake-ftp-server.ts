// An in-memory FTP server behind an injectable `basic-ftp` client. It models
// FTP's stateful working directory: uploadFrom/downloadTo/size/remove resolve
// their path against the current cwd, and cd/ensureDir change it. The adapter
// keeps cwd at the login dir ("") except briefly during an upload.
import { Buffer } from "node:buffer";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";

import type { Client } from "basic-ftp";

export const STABLE_MTIME = new Date("2024-01-02T03:04:05Z");

export interface FakeFtpServer {
  store: Map<string, Buffer>;
  symlinks: Set<string>;
  /**
   * Directories created via ensureDir. A directory also exists implicitly when
   * a stored key lives under it.
   */
  dirs: Set<string>;
  /**
   * When set, RNTO onto an existing file is refused (IIS-style) instead of
   * replacing it (the Unix-server default).
   */
  renameRefusesExisting: boolean;
  /** A new connection, with its own working directory. */
  connect: () => Client;
}

export const ftpError = (code: number, message: string): Error =>
  Object.assign(new Error(message), { code });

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

const parentDir = (path: string): string => {
  const idx = path.lastIndexOf("/");

  return idx === -1 ? "" : path.slice(0, idx);
};

export const makeFakeFtpServer = (): FakeFtpServer => {
  const store = new Map<string, Buffer>();
  const symlinks = new Set<string>();
  const dirs = new Set<string>();

  const dirExists = (dir: string): boolean => {
    if (!dir || dirs.has(dir)) {
      return true;
    }

    for (const key of store.keys()) {
      if (key.startsWith(`${dir}/`)) {
        return true;
      }
    }

    return false;
  };

  const connect = () => {
    let cwd = "";
    let progress: ((info: { bytesOverall: number }) => void) | undefined;
    const resolve = (path: string): string => (cwd ? `${cwd}/${path}` : path);

    return {
      async appendFrom(source: Readable, path: string) {
        // APPE never creates the parent directory: a real server answers 550.
        if (!dirExists(parentDir(resolve(path)))) {
          throw ftpError(550, "550 Failed to open file.");
        }

        const chunks: Buffer[] = [];

        for await (const chunk of source) {
          chunks.push(Buffer.from(chunk as Buffer));
        }

        const existing = store.get(resolve(path)) ?? Buffer.alloc(0);
        store.set(resolve(path), Buffer.concat([existing, ...chunks]));

        return { code: 226 };
      },
      cd(path: string) {
        cwd = normalizeDir(path);

        return Promise.resolve({ code: 250 });
      },
      close() {
        // no-op for the injected client
      },
      async downloadTo(dest: Writable, path: string, startAt?: number) {
        const entry = store.get(resolve(path));

        if (!entry) {
          throw ftpError(550, "550 File not found");
        }

        // `startAt` issues REST: begin the transfer at that byte offset.
        dest.end(startAt ? entry.subarray(startAt) : entry);
        await once(dest, "finish");

        return { code: 226 };
      },
      ensureDir(dir: string) {
        // basic-ftp walks the tree one segment at a time (cd, else mkdir+cd),
        // so a failure partway through leaves the cwd inside the tree. A
        // "denied" segment models a server refusing that mkdir.
        let acc = "";

        for (const segment of normalizeDir(dir).split("/")) {
          if (segment === "denied") {
            cwd = acc;

            return Promise.reject(ftpError(550, "550 Permission denied"));
          }

          acc = acc ? `${acc}/${segment}` : segment;
          dirs.add(acc);
        }

        cwd = acc;

        return Promise.resolve();
      },
      lastMod(path: string) {
        if (!store.has(resolve(path))) {
          return Promise.reject(ftpError(550, "550 not found"));
        }

        return Promise.resolve(STABLE_MTIME);
      },
      list(dir: string) {
        const prefix = normalizeDir(resolve(dir));

        if (!dirExists(prefix)) {
          return Promise.reject(ftpError(550, "550 No such directory"));
        }

        const children = new Map<string, "file" | "dir">();

        for (const key of store.keys()) {
          if (prefix && !key.startsWith(`${prefix}/`)) {
            continue;
          }

          const rest = prefix ? key.slice(prefix.length + 1) : key;
          const slash = rest.indexOf("/");
          children.set(
            slash === -1 ? rest : rest.slice(0, slash),
            slash === -1 ? "file" : "dir"
          );
        }

        const entries = [...children].map(([name, kind]) => ({
          isDirectory: kind === "dir",
          isFile: kind === "file",
          isSymbolicLink: false,
          modifiedAt: STABLE_MTIME,
          name,
          size:
            kind === "file"
              ? (store.get(prefix ? `${prefix}/${name}` : name)?.length ?? 0)
              : 0,
        }));

        for (const link of symlinks) {
          if (parentDir(link) === prefix) {
            entries.push({
              isDirectory: false,
              isFile: false,
              isSymbolicLink: true,
              modifiedAt: STABLE_MTIME,
              name: link.slice(prefix ? prefix.length + 1 : 0),
              size: 0,
            });
          }
        }

        return Promise.resolve(entries);
      },
      pwd() {
        return Promise.resolve(cwd);
      },
      remove(path: string, ignoreErrorCodes?: boolean) {
        const target = resolve(path);

        if (target.includes("boom")) {
          // Transport failure that ignoreErrorCodes doesn't swallow.
          return Promise.reject(
            Object.assign(new Error("connection reset"), { code: "ECONNRESET" })
          );
        }

        let reply: Error | undefined;

        if (target.includes("locked")) {
          reply = ftpError(550, "550 Permission denied");
        } else if (target.includes("busy")) {
          reply = ftpError(450, "450 File busy");
        } else if (!store.has(target)) {
          reply = ftpError(550, "550 not found");
        }

        if (reply) {
          // Like basic-ftp's sendIgnoringError: the flag swallows EVERY FTP
          // error reply, not just "not found".
          return ignoreErrorCodes
            ? Promise.resolve({ code: 250 })
            : Promise.reject(reply);
        }

        store.delete(target);

        return Promise.resolve({ code: 250 });
      },
      rename(from: string, to: string) {
        const src = resolve(from);
        const entry = store.get(src);

        if (!entry) {
          return Promise.reject(ftpError(550, "550 not found"));
        }

        if (server.renameRefusesExisting && store.has(resolve(to))) {
          return Promise.reject(ftpError(550, "550 File exists"));
        }

        store.delete(src);
        store.set(resolve(to), entry);

        return Promise.resolve({ code: 250 });
      },
      size(path: string) {
        const entry = store.get(resolve(path));

        if (!entry) {
          return Promise.reject(ftpError(550, "550 not found"));
        }

        return Promise.resolve(entry.length);
      },
      trackProgress(handler?: (info: { bytesOverall: number }) => void) {
        progress = handler;
      },
      async uploadFrom(source: Readable, path: string) {
        const chunks: Buffer[] = [];
        let bytesOverall = 0;

        for await (const chunk of source) {
          const buf = Buffer.from(chunk as Buffer);
          chunks.push(buf);
          bytesOverall += buf.length;
          progress?.({ bytesOverall });
        }

        store.set(resolve(path), Buffer.concat(chunks));

        return { code: 226 };
      },
    } as unknown as Client;
  };

  const server: FakeFtpServer = {
    connect,
    dirs,
    renameRefusesExisting: false,
    store,
    symlinks,
  };

  return server;
};
