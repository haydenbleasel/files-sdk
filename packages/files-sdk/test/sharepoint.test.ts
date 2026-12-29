import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { ClientSecretCredential } from "@azure/identity";
import type { AuthenticationProvider } from "@microsoft/microsoft-graph-client";
import { Client, GraphError } from "@microsoft/microsoft-graph-client";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";
import { onedrive } from "../src/onedrive/index.js";
import { sharepoint } from "../src/sharepoint/index.js";

// SharePoint resolution traffic — these are the Graph endpoints the adapter
// hits before delegating to onedrive(). Each handler is set per-test and
// returns the JSON the adapter parses.
type Handler = (path: string, body?: unknown) => Promise<unknown> | unknown;

let getHandler: Handler;
let postHandler: Handler;
let putHandler: Handler;
let deleteHandler: Handler;
let lastCalls: { method: string; path: string; body?: unknown }[];

const restoreEnv = (key: string, value: string | undefined): void => {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    process.env[key] = value;
  }
};

const fakeApi = (path: string) => ({
  delete: () => {
    lastCalls.push({ method: "DELETE", path });

    return Promise.resolve(deleteHandler(path));
  },
  get: () => {
    lastCalls.push({ method: "GET", path });

    return Promise.resolve(getHandler(path));
  },
  header: () => fakeApi(path),
  post: (body?: unknown) => {
    lastCalls.push({ body, method: "POST", path });

    return Promise.resolve(postHandler(path, body));
  },
  put: (body?: unknown) => {
    lastCalls.push({ body, method: "PUT", path });

    return Promise.resolve(putHandler(path, body));
  },
  query: () => fakeApi(path),
  responseType: () => fakeApi(path),
  top: () => fakeApi(path),
});

const fakeGraphClient = {
  api: fakeApi,
};

const originalInitWithMiddleware = Client.initWithMiddleware;
const originalCsGetToken = ClientSecretCredential.prototype.getToken;

beforeAll(() => {
  (Client as unknown as { initWithMiddleware: unknown }).initWithMiddleware =
    (_opts: { authProvider?: AuthenticationProvider }) => fakeGraphClient;
  (
    ClientSecretCredential.prototype as unknown as {
      getToken: () => unknown;
    }
  ).getToken = () =>
    Promise.resolve({
      expiresOnTimestamp: Date.now() + 3_600_000,
      token: "fake-token",
    });
});

afterAll(() => {
  (Client as unknown as { initWithMiddleware: unknown }).initWithMiddleware =
    originalInitWithMiddleware;
  (
    ClientSecretCredential.prototype as unknown as { getToken: unknown }
  ).getToken = originalCsGetToken;
});

const ENV_KEYS = [
  "SHAREPOINT_SITE_ID",
  "SHAREPOINT_SITE_URL",
  "SHAREPOINT_HOSTNAME",
  "SHAREPOINT_DRIVE_ID",
  "SHAREPOINT_DOCUMENT_LIBRARY",
  "SHAREPOINT_ACCESS_TOKEN",
  "SHAREPOINT_TENANT_ID",
  "SHAREPOINT_CLIENT_ID",
  "SHAREPOINT_CLIENT_SECRET",
  "ONEDRIVE_ACCESS_TOKEN",
  "ONEDRIVE_TENANT_ID",
  "ONEDRIVE_CLIENT_ID",
  "ONEDRIVE_CLIENT_SECRET",
];

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  lastCalls = [];
  getHandler = () => ({});
  postHandler = () => ({});
  putHandler = () => ({});
  deleteHandler = () => ({});

  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    Reflect.deleteProperty(process.env, key);
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    restoreEnv(key, savedEnv.get(key));
  }
});

const CREDS = {
  clientId: "client-1",
  clientSecret: "secret-1",
  tenantId: "tenant-1",
};

describe("sharepoint adapter", () => {
  test("construction > missing auth throws", () => {
    expect(() => sharepoint({ siteId: "site-1" })).toThrow(
      expect.objectContaining({
        code: "Invalid",
        message: expect.stringMatching(/missing auth/u),
      })
    );
  });

  test("construction > exposes name and raw", () => {
    const adapter = sharepoint({
      clientCredentials: CREDS,
      siteId: "site-1",
    });

    expect(adapter.name).toBe("sharepoint");
    expect(adapter.raw).toBe(fakeGraphClient as unknown as typeof adapter.raw);
  });

  test("resolution > siteUrl is parsed and queried via /sites/{host}:{path}", async () => {
    getHandler = (path) => {
      if (path === "/sites/contoso.sharepoint.com:/sites/marketing") {
        return { id: "site-resolved" };
      }

      if (path === "/sites/site-resolved/drive") {
        return { id: "drive-default" };
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      siteUrl: "https://contoso.sharepoint.com/sites/marketing",
    });

    // Trigger lazy resolution by calling any method.
    await adapter.list().catch(() => {
      /* ignore — list() goes through onedrive; we only need resolution */
    });

    const siteCall = lastCalls.find((c) =>
      c.path.includes(":/sites/marketing")
    );

    expect(siteCall).toBeDefined();
    expect(siteCall?.path).toBe(
      "/sites/contoso.sharepoint.com:/sites/marketing"
    );
  });

  test("resolution > documentLibrary picks named drive", async () => {
    getHandler = (path) => {
      if (path === "/sites/site-1") {
        return { id: "site-1-id" };
      }

      if (path === "/sites/site-1-id/drives") {
        return {
          value: [
            { id: "drive-docs", name: "Documents" },
            { id: "drive-reports", name: "Reports" },
          ],
        };
      }

      // Subsequent onedrive() calls — list children at the root.
      if (path === "/drives/drive-reports/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      documentLibrary: "Reports",
      hostname: "site-1",
    });

    await adapter.list();

    const childrenCall = lastCalls.find((c) =>
      c.path.startsWith("/drives/drive-reports/")
    );

    expect(childrenCall).toBeDefined();
  });

  test("resolution > missing library throws with available names", async () => {
    getHandler = (path) => {
      if (path === "/sites/site-1") {
        return { id: "site-1-id" };
      }

      if (path === "/sites/site-1-id/drives") {
        return {
          value: [
            { id: "drive-docs", name: "Documents" },
            { id: "drive-reports", name: "Reports" },
          ],
        };
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      documentLibrary: "DoesNotExist",
      hostname: "site-1",
    });

    await expect(adapter.list()).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringContaining("DoesNotExist"),
    });
    await expect(adapter.list()).rejects.toMatchObject({
      message: expect.stringContaining("Documents, Reports"),
    });
  });

  test("resolution > explicit driveId skips site resolution", async () => {
    getHandler = (path) => {
      if (path === "/drives/drive-explicit/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      driveId: "drive-explicit",
    });

    await adapter.list();
    const sitesCalls = lastCalls.filter((c) => c.path.includes("/sites/"));
    expect(sitesCalls).toHaveLength(0);
  });

  test("resolution > falls back to SHAREPOINT_SITE_ID env", async () => {
    process.env.SHAREPOINT_SITE_ID = "env-site";
    getHandler = (path) => {
      if (path === "/sites/env-site/drive") {
        return { id: "env-drive" };
      }

      if (path === "/drives/env-drive/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({ clientCredentials: CREDS });
    await adapter.list();
    expect(lastCalls.some((c) => c.path === "/sites/env-site/drive")).toBe(
      true
    );
  });

  test("resolution > an explicit site or library beats the env site and drive targets", async () => {
    process.env.SHAREPOINT_DRIVE_ID = "env-drive";
    process.env.SHAREPOINT_SITE_ID = "env-site";
    process.env.SHAREPOINT_SITE_URL = "https://env.sharepoint.com/sites/env";
    getHandler = (path) => {
      const sites: Record<string, string> = {
        "/sites/contoso.sharepoint.com": "host-site",
        "/sites/contoso.sharepoint.com:/sites/marketing": "url-site",
      };

      if (sites[path]) {
        return { id: sites[path] };
      }

      if (path.endsWith("/drive")) {
        return { id: `${path.split("/")[2]}-drive` };
      }

      if (path.endsWith("/drives")) {
        return { value: [{ id: "reports-drive", name: "Reports" }] };
      }

      return { value: [] };
    };

    const listedDrive = async (siteOpts: Record<string, string>) => {
      lastCalls = [];
      await sharepoint({ clientCredentials: CREDS, ...siteOpts }).list();

      return lastCalls.at(-1)?.path;
    };

    expect(
      await listedDrive({
        siteUrl: "https://contoso.sharepoint.com/sites/marketing",
      })
    ).toBe("/drives/url-site-drive/root/children");
    expect(await listedDrive({ hostname: "contoso.sharepoint.com" })).toBe(
      "/drives/host-site-drive/root/children"
    );
    // A library picked in code still resolves against the env site.
    expect(await listedDrive({ documentLibrary: "Reports" })).toBe(
      "/drives/reports-drive/root/children"
    );
    expect(lastCalls.some((c) => c.path === "/sites/env-site/drives")).toBe(
      true
    );
    // With no site or library option, the env drive stands in as before.
    expect(await listedDrive({})).toBe("/drives/env-drive/root/children");
  });

  test("resolution > SHAREPOINT_HOSTNAME pairs with an explicit sitePath", async () => {
    process.env.SHAREPOINT_HOSTNAME = "contoso.sharepoint.com";
    process.env.SHAREPOINT_SITE_ID = "env-site";
    getHandler = (path) => {
      if (path === "/sites/contoso.sharepoint.com:/sites/hr") {
        return { id: "hr-site" };
      }

      if (path === "/sites/hr-site/drive") {
        return { id: "hr-drive" };
      }

      return { value: [] };
    };

    await sharepoint({
      clientCredentials: CREDS,
      sitePath: "/sites/hr",
    }).list();
    expect(lastCalls.at(-1)?.path).toBe("/drives/hr-drive/root/children");
  });

  test("resolution > falls back to ONEDRIVE_* creds when SHAREPOINT_* absent", async () => {
    process.env.ONEDRIVE_TENANT_ID = "od-tenant";
    process.env.ONEDRIVE_CLIENT_ID = "od-client";
    process.env.ONEDRIVE_CLIENT_SECRET = "od-secret";
    getHandler = (path) => {
      if (path === "/drives/d/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({ driveId: "d" });
    await adapter.list();
    expect(lastCalls.some((c) => c.path === "/drives/d/root/children")).toBe(
      true
    );
  });

  test("resolution > caches the resolved drive across calls", async () => {
    let siteLookups = 0;
    getHandler = (path) => {
      if (path === "/sites/site-1") {
        siteLookups += 1;

        return { id: "site-1-id" };
      }

      if (path === "/sites/site-1-id/drive") {
        return { id: "drive-default" };
      }

      if (path === "/drives/drive-default/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      hostname: "site-1",
    });

    await adapter.list();
    await adapter.list();
    await adapter.list();
    expect(siteLookups).toBe(1);
  });

  test("resolution > retries after a failure (does not cache rejection)", async () => {
    let attempt = 0;
    getHandler = (path) => {
      if (path === "/sites/site-1") {
        attempt += 1;

        if (attempt === 1) {
          throw new Error("transient");
        }

        return { id: "site-1-id" };
      }

      if (path === "/sites/site-1-id/drive") {
        return { id: "d" };
      }

      if (path === "/drives/d/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      hostname: "site-1",
    });

    await expect(adapter.list()).rejects.toBeDefined();
    const result = await adapter.list();
    expect(result.items).toEqual([]);
    expect(attempt).toBe(2);
  });

  test("resolution > Graph errors during site/drive lookup are classified", async () => {
    getHandler = (path) => {
      if (path === "/sites/denied") {
        throw new GraphError(403, "Access denied");
      }

      if (path === "/sites/missing") {
        const err = new GraphError(404, "Not found");
        err.code = "itemNotFound";
        throw err;
      }

      return {};
    };

    await expect(
      sharepoint({ clientCredentials: CREDS, hostname: "denied" }).list()
    ).rejects.toMatchObject({ code: "Unauthorized" });
    await expect(
      sharepoint({ clientCredentials: CREDS, hostname: "missing" }).list()
    ).rejects.toMatchObject({ code: "NotFound" });
  });

  test("resolution > ONEDRIVE_* drive targets in env don't clash with the resolved drive", async () => {
    process.env.ONEDRIVE_SITE_ID = "unrelated-site";
    process.env.ONEDRIVE_USER_ID = "unrelated-user";

    try {
      getHandler = (path) =>
        path === "/drives/d/root/children" ? { value: [] } : {};
      const adapter = sharepoint({ clientCredentials: CREDS, driveId: "d" });
      const result = await adapter.list();
      expect(result.items).toEqual([]);
      expect(lastCalls.at(-1)?.path).toBe("/drives/d/root/children");
    } finally {
      Reflect.deleteProperty(process.env, "ONEDRIVE_SITE_ID");
      Reflect.deleteProperty(process.env, "ONEDRIVE_USER_ID");
    }
  });

  test("error relabel > 'OneDrive error' becomes 'SharePoint error'", async () => {
    getHandler = (path) => {
      if (path === "/drives/d/root:/missing:") {
        const err = new GraphError(404, "Not found");
        err.code = "itemNotFound";
        throw err;
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      driveId: "d",
    });

    // head() routes through itemApiPath which is /drives/d/root:/missing:
    try {
      await adapter.head("missing");
      expect.unreachable();
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  test("error relabel > Provider message gets relabeled", async () => {
    // Onedrive throws Provider with "OneDrive error" message on unmappable
    // failures. Force one by making the inner client throw a non-Graph error.
    getHandler = (path) => {
      if (path === "/drives/d/root:/k:") {
        const e = new Error("OneDrive error") as Error & {
          statusCode: number;
        };

        e.statusCode = 500;
        throw e;
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      driveId: "d",
    });

    try {
      await adapter.head("k");
      expect.unreachable();
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).message).toContain("SharePoint error");
      expect((error as FilesError).message).not.toContain("OneDrive error");
    }
  });

  test("upload > delegates to inner onedrive() (PUT to drives/.../content)", async () => {
    getHandler = (path) => {
      if (path === "/drives/d/root:/hello.txt:") {
        return {
          eTag: '"new-etag"',
          file: { mimeType: "text/plain" },
          id: "item-1",
          lastModifiedDateTime: "2024-01-01T00:00:00Z",
          name: "hello.txt",
          size: 5,
        };
      }

      return {};
    };

    putHandler = (path) => {
      if (path === "/drives/d/root:/hello.txt:/content") {
        return {
          eTag: '"new-etag"',
          file: { mimeType: "text/plain" },
          id: "item-1",
          lastModifiedDateTime: "2024-01-01T00:00:00Z",
          name: "hello.txt",
          size: 5,
        };
      }

      return {};
    };

    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
      }),
    });

    const result = await files.upload("hello.txt", "hello");
    expect(result.size).toBe(5);
    expect(result.contentType).toBe("text/plain; charset=utf-8");

    const putCall = lastCalls.find(
      (c) => c.method === "PUT" && c.path.endsWith(":/content")
    );

    expect(putCall).toBeDefined();
  });

  test("capabilities > mirror the inner onedrive adapter's declaration", () => {
    const adapter = sharepoint({ clientCredentials: CREDS, driveId: "d" });
    // The inner adapter only exists after drive resolution, so sharepoint
    // hand-copies its declaration; this keeps the two from drifting.
    expect(adapter.capabilities).toEqual(
      onedrive({ client: fakeGraphClient as unknown as Client }).capabilities
    );
    const caps = new Files({ adapter }).capabilities;
    expect(caps.delimiter).toBe("slash");
    expect(caps.rangeRead).toBe(true);
    expect(caps.serverSideCopy).toBe(true);
    expect(caps.signedUpload).toEqual({
      contentType: false,
      maxSize: false,
      supported: true,
    });
    expect(caps.signedUrl).toEqual({
      contentType: false,
      disposition: false,
      expiry: "none",
      supported: false,
    });
    expect(caps.publicUrl).toBe(false);
  });

  test("capabilities > publicUrl follows publicByDefault like the inner adapter", () => {
    const adapter = sharepoint({
      clientCredentials: CREDS,
      driveId: "d",
      publicByDefault: true,
    });

    expect(adapter.capabilities).toEqual(
      onedrive({
        client: fakeGraphClient as unknown as Client,
        publicByDefault: true,
      }).capabilities
    );
    expect(new Files({ adapter }).capabilities.publicUrl).toBe(true);
  });

  test("signedUploadUrl > delegates to createUploadSession", async () => {
    postHandler = (path) => {
      if (path === "/drives/d/root:/big.bin:/createUploadSession") {
        return {
          expirationDateTime: new Date(Date.now() + 3_600_000).toISOString(),
          uploadUrl: "https://upload.example.com/session-abc",
        };
      }

      return {};
    };

    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
      }),
    });

    const signed = await files.signedUploadUrl("big.bin", {
      expiresIn: 3600,
    });

    expect(signed.method).toBe("PUT");

    if (signed.method !== "PUT") {
      throw new Error("expected PUT shape");
    }

    expect(signed.url).toBe("https://upload.example.com/session-abc");
  });

  test("signedUploadUrl > rejects maxSize before creating an upload session", async () => {
    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
      }),
    });

    await expect(
      files.signedUploadUrl("big.bin", { expiresIn: 3600, maxSize: 1024 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/maxSize.*minSize|content-length-range/iu),
    });
    expect(lastCalls.some((c) => c.path.endsWith("/createUploadSession"))).toBe(
      false
    );
  });

  test("signedUploadUrl > rejects minSize before creating an upload session", async () => {
    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
      }),
    });

    await expect(
      files.signedUploadUrl("big.bin", { expiresIn: 3600, minSize: 1 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/maxSize.*minSize|content-length-range/iu),
    });
    expect(lastCalls.some((c) => c.path.endsWith("/createUploadSession"))).toBe(
      false
    );
  });

  test("siteUrl > non-URL string throws Invalid", async () => {
    const adapter = sharepoint({
      clientCredentials: CREDS,
      siteUrl: "not a url",
    });

    await expect(adapter.list()).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringContaining("not a valid URL"),
    });
  });

  test("client escape hatch > accepts pre-built Client", async () => {
    const adapter = sharepoint({
      client: fakeGraphClient as unknown as Client,
      driveId: "d",
    });

    getHandler = (path) => {
      if (path === "/drives/d/root/children") {
        return { value: [] };
      }

      return {};
    };

    const result = await adapter.list();
    expect(result.items).toEqual([]);
  });

  test("auth > oauth refresh-token shape is accepted", async () => {
    getHandler = (path) => {
      if (path === "/drives/d/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({
      driveId: "d",
      oauth: {
        clientId: "oc",
        clientSecret: "os",
        refreshToken: "rt",
      },
    });

    const result = await adapter.list();
    expect(result.items).toEqual([]);
  });

  test("auth > accessToken string is accepted", async () => {
    getHandler = (path) => {
      if (path === "/drives/d/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({
      accessToken: "static-token",
      driveId: "d",
    });

    const result = await adapter.list();
    expect(result.items).toEqual([]);
  });

  test("auth > accessToken async function is accepted", async () => {
    getHandler = (path) => {
      if (path === "/drives/d/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({
      accessToken: () => Promise.resolve("async-token"),
      driveId: "d",
    });

    const result = await adapter.list();
    expect(result.items).toEqual([]);
  });

  test("auth > SHAREPOINT_ACCESS_TOKEN env is honored", async () => {
    process.env.SHAREPOINT_ACCESS_TOKEN = "env-sp-token";
    getHandler = (path) => {
      if (path === "/drives/d/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({ driveId: "d" });
    const result = await adapter.list();
    expect(result.items).toEqual([]);
  });

  test("auth > ONEDRIVE_ACCESS_TOKEN env is honored as fallback", async () => {
    process.env.ONEDRIVE_ACCESS_TOKEN = "env-od-token";
    getHandler = (path) => {
      if (path === "/drives/d/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({ driveId: "d" });
    const result = await adapter.list();
    expect(result.items).toEqual([]);
  });

  test("resolution > missing site selector throws Invalid on first call", async () => {
    const adapter = sharepoint({ clientCredentials: CREDS });
    await expect(adapter.list()).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringContaining("site selection required"),
    });
  });

  test("resolution > site lookup returning no id throws", async () => {
    getHandler = (path) => {
      if (path === "/sites/missing-host") {
        // no id
        return {};
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      hostname: "missing-host",
    });

    await expect(adapter.list()).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringContaining("returned no id"),
    });
  });

  test("resolution > default drive lookup returning no id throws", async () => {
    getHandler = (path) => {
      if (path === "/sites/site-1") {
        return { id: "site-id" };
      }

      if (path === "/sites/site-id/drive") {
        // no id
        return {};
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      hostname: "site-1",
    });

    await expect(adapter.list()).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringContaining("default drive"),
    });
  });

  test("resolution > hostname + sitePath builds /sites/{host}:/{path}", async () => {
    let captured = "";
    getHandler = (path) => {
      if (path.startsWith("/sites/contoso") && path.includes(":/")) {
        captured = path;

        return { id: "site-id" };
      }

      if (path === "/sites/site-id/drive") {
        return { id: "d" };
      }

      if (path === "/drives/d/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      hostname: "contoso.sharepoint.com",
      sitePath: "/sites/legal",
    });

    await adapter.list();
    expect(captured).toBe("/sites/contoso.sharepoint.com:/sites/legal");
  });

  test("rootFolderPath > pre-resolution getter trims surrounding slashes", () => {
    const adapter = sharepoint({
      clientCredentials: CREDS,
      driveId: "d",
      rootFolderPath: "/Uploads/2024/",
    });

    expect(adapter.rootFolderPath).toBe("Uploads/2024");
  });

  test("rootFolderPath > defaults to empty string when unset", () => {
    const adapter = sharepoint({
      clientCredentials: CREDS,
      driveId: "d",
    });

    expect(adapter.rootFolderPath).toBe("");
  });

  test("rootFolderPath > rejects dot segments in roots and delegated keys", async () => {
    const unsafeRoot = sharepoint({
      clientCredentials: CREDS,
      driveId: "d",
      rootFolderPath: "../Uploads",
    });

    await expect(unsafeRoot.list()).rejects.toThrow(
      /rootFolderPath must not contain/u
    );

    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
        rootFolderPath: "Uploads",
      }),
    });

    await expect(files.download("../secret.txt")).rejects.toThrow(
      /key must not contain/u
    );
    expect(lastCalls).toEqual([]);
  });

  test("delete > delegates to onedrive (DELETE on item path)", async () => {
    deleteHandler = () => Promise.resolve({});

    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
      }),
    });

    await files.delete("hello.txt");

    const deleteCall = lastCalls.find(
      (c) => c.method === "DELETE" && c.path === "/drives/d/root:/hello.txt:"
    );

    expect(deleteCall).toBeDefined();
  });

  test("head > delegates to onedrive (GET on item path)", async () => {
    getHandler = (path) => {
      if (path === "/drives/d/root:/hello.txt:") {
        return {
          eTag: '"e1"',
          file: { mimeType: "text/plain" },
          id: "id1",
          lastModifiedDateTime: "2024-01-02T03:04:05.000Z",
          name: "hello.txt",
          size: 5,
        };
      }

      return {};
    };

    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
      }),
    });

    const file = await files.head("hello.txt");
    expect(file.size).toBe(5);
    expect(file.contentType).toBe("text/plain");
    expect(file.etag).toBe("e1");
  });

  test("download > delegates to onedrive and returns body", async () => {
    getHandler = (path) => {
      if (path === "/drives/d/root:/hello.txt:") {
        return {
          eTag: '"e1"',
          file: { mimeType: "text/plain" },
          id: "id1",
          lastModifiedDateTime: "2024-01-02T03:04:05.000Z",
          name: "hello.txt",
          size: 5,
        };
      }

      if (path === "/drives/d/root:/hello.txt:/content") {
        return new TextEncoder().encode("hello").buffer;
      }

      return {};
    };

    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
      }),
    });

    const file = await files.download("hello.txt");
    expect(await file.text()).toBe("hello");
  });

  test("download > closes the content when only the metadata fails", async () => {
    const cancelled = Promise.withResolvers<unknown>();
    getHandler = (path) =>
      path.endsWith("/content")
        ? new ReadableStream({ cancel: cancelled.resolve })
        : Promise.reject(new GraphError(429, "throttled"));

    const files = new Files({
      adapter: sharepoint({ clientCredentials: CREDS, driveId: "d" }),
      retries: 0,
    });

    await expect(
      files.download("hello.txt", { as: "stream" })
    ).rejects.toMatchObject({ code: "Provider", message: "throttled" });
    await cancelled.promise;
  });

  test("exists > delegates to onedrive (true)", async () => {
    getHandler = (path) => {
      if (path === "/drives/d/root:/hello.txt:") {
        return { id: "id1" };
      }

      return {};
    };

    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
      }),
    });

    await expect(files.exists("hello.txt")).resolves.toBe(true);
  });

  test("exists > delegates to onedrive (false on 404)", async () => {
    getHandler = (path) => {
      if (path === "/drives/d/root:/missing.txt:") {
        const err = new GraphError(404, "Not found");
        err.code = "itemNotFound";
        throw err;
      }

      return {};
    };

    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
      }),
    });

    await expect(files.exists("missing.txt")).resolves.toBe(false);
  });

  test("upload > resumable uploads delegate to the inner Graph upload session", async () => {
    const CHUNK = 320 * 1024;
    postHandler = (path) => {
      if (path === "/drives/d/root:/big.bin:/createUploadSession") {
        return { uploadUrl: "https://contoso.sharepoint.com/up/session/1" };
      }

      return {};
    };

    const ranges: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = mock((_url: string, init: RequestInit = {}) => {
      const range =
        (init.headers as Record<string, string>)["Content-Range"] ?? "";

      ranges.push(range);

      return Promise.resolve(
        range.startsWith(`bytes 0-${CHUNK - 1}`)
          ? new Response(null, { status: 202 })
          : Response.json(
              {
                eTag: '"sp-etag"',
                file: { mimeType: "application/octet-stream" },
                name: "big.bin",
                size: CHUNK + 5,
              },
              { status: 201 }
            )
      );
    }) as unknown as typeof globalThis.fetch;

    try {
      const adapter = sharepoint({ clientCredentials: CREDS, driveId: "d" });
      const files = new Files({ adapter });
      expect(files.capabilities.resumable).toBe(true);
      const control = new UploadControl();

      const result = await files.upload("big.bin", new Uint8Array(CHUNK + 5), {
        control,
        multipart: { partSize: CHUNK },
      });

      expect(result.etag).toBe("sp-etag");
      expect(control.status).toBe("completed");
      expect(control.session?.provider).toBe("onedrive");
      expect(ranges).toEqual([
        `bytes 0-${CHUNK - 1}/${CHUNK + 5}`,
        `bytes ${CHUNK}-${CHUNK + 4}/${CHUNK + 5}`,
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("upload > resuming replays adopt() onto the lazily created driver", async () => {
    const CHUNK = 320 * 1024;
    const methods: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = mock((_url: string, init: RequestInit = {}) => {
      methods.push(init.method ?? "GET");

      if (init.method === "GET") {
        return Promise.resolve(
          Response.json({ nextExpectedRanges: [`${CHUNK}-`] })
        );
      }

      return Promise.resolve(
        Response.json(
          {
            eTag: '"sp-etag"',
            file: { mimeType: "application/octet-stream" },
            name: "big.bin",
            size: CHUNK + 5,
          },
          { status: 201 }
        )
      );
    }) as unknown as typeof globalThis.fetch;

    try {
      const files = new Files({
        adapter: sharepoint({ clientCredentials: CREDS, driveId: "d" }),
      });

      const token: ResumableUploadSession = {
        itemPath: "big.bin",
        provider: "onedrive",
        uploadUrl: "https://contoso.sharepoint.com/up/session/1",
      };

      const result = await files.upload("big.bin", new Uint8Array(CHUNK + 5), {
        control: UploadControl.from(token),
        multipart: { partSize: CHUNK },
      });

      expect(result.size).toBe(CHUNK + 5);
      // Probe (GET) then a single PUT for the remaining tail — no new session.
      expect(methods).toEqual(["GET", "PUT"]);
      expect(
        lastCalls.some((c) => c.path.endsWith("/createUploadSession"))
      ).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("upload > a mismatched resume token is rejected by the inner driver", async () => {
    const files = new Files({
      adapter: sharepoint({ clientCredentials: CREDS, driveId: "d" }),
    });

    const token = {
      bucket: "b",
      key: "big.bin",
      provider: "gcs",
      uri: "u",
    } as ResumableUploadSession;

    await expect(
      files.upload("big.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/Cannot resume a gcs/u),
    });
  });

  test("upload > abort discards the session through the lazy driver", async () => {
    const CHUNK = 320 * 1024;
    postHandler = (path) => {
      if (path === "/drives/d/root:/ab.bin:/createUploadSession") {
        return { uploadUrl: "https://contoso.sharepoint.com/up/session/2" };
      }

      return {};
    };

    const methods: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = mock((_url: string, init: RequestInit = {}) => {
      methods.push(init.method ?? "GET");

      return Promise.resolve(new Response(null, { status: 202 }));
    }) as unknown as typeof globalThis.fetch;

    try {
      const files = new Files({
        adapter: sharepoint({ clientCredentials: CREDS, driveId: "d" }),
      });

      const control = new UploadControl();
      let aborting: Promise<void> | undefined;

      const promise = files.upload("ab.bin", new Uint8Array(CHUNK * 3), {
        control,
        multipart: { partSize: CHUNK },
        onProgress: ({ loaded }) => {
          if (loaded >= CHUNK && !aborting) {
            aborting = control.abort();
          }
        },
      });

      await expect(promise).rejects.toMatchObject({ aborted: true });
      await aborting;
      expect(control.status).toBe("aborted");
      expect(methods).toContain("DELETE");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("upload > partSize is unavailable before the driver resolves", () => {
    const adapter = sharepoint({ clientCredentials: CREDS, driveId: "d" });
    const driver = adapter.resumableUpload?.("big.bin", {});
    expect(driver?.mode).toBe("offset");
    expect(() => driver?.partSize).toThrow(/upload session not started/u);
    expect(() => driver?.partSize).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
  });

  test("copy > delegates to onedrive (POST /copy + monitor)", async () => {
    let monitorHit = false;
    postHandler = (path) => {
      if (path === "/drives/d/root:/src.txt:/copy") {
        return new Response(null, {
          headers: { location: "https://monitor.example.com/op-1" },
          status: 202,
        });
      }

      return {};
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = mock(() => {
      monitorHit = true;

      return Promise.resolve(
        Response.json(
          { status: "completed" },
          {
            headers: { "content-type": "application/json" },
            status: 200,
          }
        )
      );
    }) as unknown as typeof globalThis.fetch;

    try {
      const files = new Files({
        adapter: sharepoint({
          clientCredentials: CREDS,
          driveId: "d",
        }),
      });

      await files.copy("src.txt", "dest.txt");
      expect(monitorHit).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("url > publicByDefault=true delegates to inner createLink", async () => {
    postHandler = (path) => {
      if (path === "/drives/d/root:/k:/createLink") {
        return { link: { webUrl: "https://share.example.com/abc" } };
      }

      return {};
    };

    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
        publicByDefault: true,
      }),
    });

    const url = await files.url("k");
    expect(url).toBe("https://share.example.com/abc");
  });

  test("url > default (publicByDefault=false) propagates inner throw, relabeled", async () => {
    const files = new Files({
      adapter: sharepoint({
        clientCredentials: CREDS,
        driveId: "d",
      }),
    });

    await expect(files.url("k")).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("url()"),
    });
  });

  test("copyTimeoutMs > is forwarded to inner onedrive()", async () => {
    // Force the monitor poll loop to time out by returning inProgress forever.
    postHandler = (path) => {
      if (path === "/drives/d/root:/src.txt:/copy") {
        return new Response(null, {
          headers: { location: "https://monitor.example.com/never" },
          status: 202,
        });
      }

      return {};
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = mock(() =>
      Promise.resolve(
        Response.json(
          { status: "inProgress" },
          {
            headers: { "content-type": "application/json" },
            status: 200,
          }
        )
      )
    ) as unknown as typeof globalThis.fetch;

    try {
      const adapter = sharepoint({
        clientCredentials: CREDS,
        copyTimeoutMs: 10,
        driveId: "d",
      });

      await expect(adapter.copy("src.txt", "dest.txt")).rejects.toMatchObject({
        code: "Provider",
        message: expect.stringContaining("did not finish within 10ms"),
        permanent: true,
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("clientCredentials direct > works without env vars", async () => {
    getHandler = (path) => {
      if (path === "/drives/d/root/children") {
        return { value: [] };
      }

      return {};
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      driveId: "d",
    });

    const result = await adapter.list();
    expect(result.items).toEqual([]);
  });

  test("clientCredentials direct > list cursors stay bound to rootFolderPath", async () => {
    const adapter = sharepoint({
      clientCredentials: CREDS,
      driveId: "d",
      rootFolderPath: "safe",
    });

    await expect(
      adapter.list({
        cursor:
          "https://graph.microsoft.com/v1.0/drives/d/root/children?$skiptoken=abc",
      })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringContaining("cursor"),
    });
    expect(lastCalls).toEqual([]);

    getHandler = (path) => {
      if (path === "/drives/d/root:/safe:/children?$skiptoken=abc") {
        return { value: [] };
      }

      return {};
    };

    const result = await adapter.list({
      cursor:
        "https://graph.microsoft.com/v1.0/drives/d/root:/safe:/children?$skiptoken=abc",
    });

    expect(result.items).toEqual([]);
    expect(lastCalls.at(-1)?.path).toBe(
      "/drives/d/root:/safe:/children?$skiptoken=abc"
    );
  });

  test("non-OneDrive error > passes through unchanged (no relabel)", async () => {
    getHandler = () => {
      throw new Error("plain non-graph error");
    };

    const adapter = sharepoint({
      clientCredentials: CREDS,
      hostname: "site-1",
    });

    try {
      await adapter.list();
      expect.unreachable();
    } catch (error: unknown) {
      const e = error as Error;
      expect(e.message).toContain("plain non-graph error");
    }
  });
});
