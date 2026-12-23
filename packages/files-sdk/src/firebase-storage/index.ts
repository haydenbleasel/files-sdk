import type { Bucket } from "@google-cloud/storage";
import type { App } from "firebase-admin/app";

import type { Adapter } from "../index.js";
import { readEnv } from "../internal/env.js";
import { FilesError } from "../internal/errors.js";
import { gcsBucketAdapter, gcsErrorMapper } from "../internal/gcs-bucket.js";
import { isFunction, isObject } from "../internal/is.js";
import {
  loadFirebaseAdminApp,
  loadFirebaseAdminStorage,
} from "./firebase-admin-loader.js";

export interface FirebaseStorageAdapterOptions {
  /**
   * Storage bucket name. With an `app`, falls back to the app's own
   * `options.storageBucket`, then `FIREBASE_STORAGE_BUCKET`. Otherwise falls
   * back to `FIREBASE_STORAGE_BUCKET`, then `<projectId>.firebasestorage.app`
   * if `projectId` is known. The Firebase
   * console shows the bucket as `<project>.appspot.com` on older projects
   * and `<project>.firebasestorage.app` on newer ones — pass the literal
   * name from the console rather than relying on the default.
   */
  bucket?: string;
  /**
   * GCP project ID. Falls back to `FIREBASE_PROJECT_ID`, then
   * `GOOGLE_CLOUD_PROJECT`, then `GCLOUD_PROJECT`. Optional — Application
   * Default Credentials carry a project ID and the SDK will discover it
   * automatically.
   */
  projectId?: string;
  /**
   * Inline service-account credentials. Useful when you only have
   * `clientEmail` + `privateKey` available as separate env vars (e.g.
   * Vercel/Netlify) and don't want to materialize a JSON file.
   *
   * Credential precedence: `app`, then `serviceAccountPath`, then this
   * option, then `GOOGLE_APPLICATION_CREDENTIALS` (read through Application
   * Default Credentials, so any ADC file type works: service account,
   * workload identity federation, or `authorized_user`), then
   * `FIREBASE_CLIENT_EMAIL` + `FIREBASE_PRIVATE_KEY`, then ambient ADC
   * (e.g. the metadata server). Explicit options always beat environment
   * variables.
   */
  credentials?: { clientEmail: string; privateKey: string };
  /**
   * Path to a service-account JSON file (passed to `cert()`, so it must be a
   * service-account key). Takes precedence over inline `credentials` and
   * every environment variable. For other credential files (workload
   * identity federation, `authorized_user`), set
   * `GOOGLE_APPLICATION_CREDENTIALS` instead, which the adapter reads
   * through Application Default Credentials.
   */
  serviceAccountPath?: string;
  /**
   * Existing Firebase {@link App} or `@google-cloud/storage` {@link Bucket}.
   * Highest precedence — when passed, all other credential options are
   * ignored. Useful when the consumer already initializes Firebase elsewhere
   * (e.g. for Firestore/Auth) and wants to share the app.
   */
  app?: App | Bucket;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` and skips signing — appropriate for a public
   * bucket or a CDN in front of Firebase Storage. When unset, `url()` falls
   * back to a V4 signed read URL (default expiry: 1 hour); passing
   * `expiresIn` or `responseContentDisposition` still signs. Firebase's
   * `?alt=media&token=...` download-token URL form is out of scope for v1;
   * reach for `adapter.raw` if you need it.
   */
  publicBaseUrl?: string;
  /**
   * Default expiry, in seconds, for the V4 signed URLs returned by `url()`
   * when `publicBaseUrl` is not set. Defaults to 3600 (1 hour). Per-call
   * `url(key, { expiresIn })` overrides. GCS V4 caps at 7 days.
   */
  defaultUrlExpiresIn?: number;
  /**
   * Internal Firebase app name. Allows multiple adapter instances pointing
   * at different projects to coexist without the `initializeApp()` "default
   * app already exists" error. Defaults to a stable name derived from the
   * project ID and bucket; only set this if you have a reason.
   */
  appName?: string;
}

export type FirebaseStorageAdapter = Adapter<Bucket> & {
  readonly bucket: string;
};

export const mapFirebaseStorageError = gcsErrorMapper("Firebase Storage error");

// `Bucket` instances expose `file()` and `getFiles()` directly; `App`
// instances need to be threaded through `getStorage().bucket()`. We accept
// either form via `opts.app` for parity with how other adapters accept
// pre-built clients.
const isBucket = (candidate: unknown): candidate is Bucket =>
  // oxlint-disable-next-line sonarjs/expression-complexity -- structural type-guard: the &&-chain of member checks is the predicate.
  isObject(candidate) &&
  "file" in candidate &&
  isFunction(candidate.file) &&
  "getFiles" in candidate &&
  isFunction(candidate.getFiles);

const resolveBucketName = (
  projectId: string | undefined,
  explicit: string | undefined
): string => {
  const fromOpts = explicit ?? readEnv("FIREBASE_STORAGE_BUCKET");

  if (fromOpts) {
    return fromOpts;
  }

  if (projectId) {
    return `${projectId}.firebasestorage.app`;
  }

  throw new FilesError(
    "Invalid",
    "firebase-storage adapter: missing bucket. Pass `bucket` (e.g. `<project>.firebasestorage.app`) or set FIREBASE_STORAGE_BUCKET."
  );
};

// firebase-admin bundles its own (often older) copy of `@google-cloud/storage`,
// so `getStorage().bucket()` is typed against that copy's `Bucket`. It is the
// same runtime object as the SDK's `@google-cloud/storage` `Bucket`, so re-type
// it as ours to keep the adapter's types consistent regardless of which copy
// each dependency resolves to. Without this, the build's tsc fails on Linux CI
// where the two copies diverge (7.19 vs 7.21) even though it passes on macOS.
const adminBucket = (app: App, name?: string): Bucket => {
  const { getStorage } = loadFirebaseAdminStorage();
  const bucket = name ? getStorage(app).bucket(name) : getStorage(app).bucket();

  // SAFETY: same runtime class, two copies of its declaration (see above);
  // the copies differ only in private members, so TS rejects a direct
  // assertion between them.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- firebase-admin's nested @google-cloud/storage copy declares a Bucket TS deems unrelated to ours; see SAFETY above
  return bucket as unknown as Bucket;
};

const buildBucket = (opts: FirebaseStorageAdapterOptions): Bucket => {
  if (opts.app) {
    if (isBucket(opts.app)) {
      return opts.app;
    }

    // The app's own `storageBucket` beats the env var: in a process serving
    // several Firebase projects, `FIREBASE_STORAGE_BUCKET` belongs to one of
    // them and must not pair another project's credentials with its bucket.
    const bucketName =
      opts.bucket ??
      opts.app.options.storageBucket ??
      readEnv("FIREBASE_STORAGE_BUCKET") ??
      "";

    return adminBucket(opts.app, bucketName || undefined);
  }

  const projectId =
    opts.projectId ??
    readEnv("FIREBASE_PROJECT_ID") ??
    readEnv("GOOGLE_CLOUD_PROJECT") ??
    readEnv("GCLOUD_PROJECT");

  // Explicit options beat every environment variable. Among the env vars,
  // `GOOGLE_APPLICATION_CREDENTIALS` keeps its lead over the
  // `FIREBASE_CLIENT_EMAIL` + `FIREBASE_PRIVATE_KEY` pair, but it goes
  // through `applicationDefault()`, which reads the file itself and accepts
  // every ADC type (`cert()` only takes a service-account key, so workload
  // identity and `authorized_user` files used to crash).
  const inlineCredentials = (() => {
    if (opts.credentials) {
      return opts.credentials;
    }

    if (readEnv("GOOGLE_APPLICATION_CREDENTIALS")) {
      return;
    }

    const clientEmail = readEnv("FIREBASE_CLIENT_EMAIL");
    const privateKey = readEnv("FIREBASE_PRIVATE_KEY");

    if (clientEmail && privateKey) {
      return { clientEmail, privateKey };
    }
  })();

  const storageBucket = resolveBucketName(projectId, opts.bucket);

  // initializeApp() throws if called twice for the same name, so derive a
  // stable name per (project, bucket) pair and reuse an existing app when
  // present. This lets callers construct adapters freely without leaking
  // app instances or fighting Firebase's idempotency rules.
  const appName =
    opts.appName ?? `files-sdk:${projectId ?? "default"}:${storageBucket}`;

  const { applicationDefault, cert, getApps, initializeApp } =
    loadFirebaseAdminApp();

  const existing = getApps().find((a) => a.name === appName);

  const app =
    existing ??
    initializeApp(
      {
        ...(projectId && { projectId }),
        credential: (() => {
          if (opts.serviceAccountPath) {
            return cert(opts.serviceAccountPath);
          }

          if (inlineCredentials) {
            // Firebase normalizes \\n -> \n in env-sourced private keys,
            // but only when the env var is read directly. When threaded
            // through user code the escape may survive — handle it here so
            // callers don't have to.
            return cert({
              clientEmail: inlineCredentials.clientEmail,
              privateKey: inlineCredentials.privateKey.replaceAll(
                String.raw`\n`,
                "\n"
              ),
              ...(projectId && { projectId }),
            });
          }

          return applicationDefault();
        })(),
        storageBucket,
      },
      appName
    );

  return adminBucket(app, storageBucket);
};

export const firebaseStorage = (
  opts: FirebaseStorageAdapterOptions = {}
): FirebaseStorageAdapter => {
  const bucket = buildBucket(opts);

  return gcsBucketAdapter({
    bucket,
    bucketName: bucket.name,
    defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
    mapError: mapFirebaseStorageError,
    name: "firebase-storage",
    publicBaseUrl: opts.publicBaseUrl,
    raw: bucket,
  });
};
