# Files SDK

A unified TypeScript storage SDK for object and blob backends: Amazon S3, Cloudflare R2, Vercel Blob, Google Cloud Storage, Azure Blob Storage and dozens more. One small, honest API. Web-standard I/O. An escape hatch when you need the native client.

Documentation, guides and the full adapter list are at [files-sdk.dev](https://files-sdk.dev).

[![npm downloads](https://img.shields.io/npm/dm/files-sdk.svg)](https://www.npmjs.com/package/files-sdk) [![Socket Badge](https://badge.socket.dev/npm/package/files-sdk/latest)](https://socket.dev/npm/package/files-sdk/overview/latest) ![CodeRabbit Pull Request Reviews](https://img.shields.io/coderabbit/prs/github/haydenbleasel/files-sdk?utm_source=oss&utm_medium=github&utm_campaign=haydenbleasel%2Ffiles-sdk&labelColor=171717&color=FF570A&link=https%3A%2F%2Fcoderabbit.ai&label=CodeRabbit+Reviews)

## Install

```sh
npm install files-sdk
```

Requires Node.js 22+ (also runs on Bun, Deno, and Cloudflare Workers).

Each provider's native SDK is an **optional peer dependency** — install only the ones you actually use, alongside `files-sdk` itself. A few examples:

```sh
# S3 (and any S3-compatible: R2, MinIO, DigitalOcean Spaces, Backblaze B2, Wasabi, …)
npm install files-sdk @aws-sdk/client-s3 @aws-sdk/s3-presigned-post @aws-sdk/s3-request-presigner

# Google Cloud Storage
npm install files-sdk @google-cloud/storage

# Azure Blob Storage (add @azure/identity to authenticate with a Microsoft Entra `credential`)
npm install files-sdk @azure/storage-blob

# Vercel Blob
npm install files-sdk @vercel/blob
```

See [files-sdk.dev](https://files-sdk.dev) for the per-adapter install command. If you import an adapter without its peer installed, Node will throw `ERR_MODULE_NOT_FOUND` naming the missing package.

## Quick start

```ts
import { Files } from "files-sdk";
import { s3 } from "files-sdk/s3";

const files = new Files({
  adapter: s3({ bucket: "uploads" }),
});

await files.upload("avatars/abc.png", file, { contentType: "image/png" });
const got = await files.download("avatars/abc.png");
const exists = await files.exists("avatars/abc.png");
```

Swap the adapter import (`files-sdk/r2`, `files-sdk/gcs`, `files-sdk/azure`, …) and the rest of your code stays the same.

### Runtime provider selection

Node.js tools that choose a provider at runtime can use the lazy loader instead of maintaining their own adapter registry:

```ts
import { loadFiles } from "files-sdk/loader";

const { files, provider } = await loadFiles({
  bucket: "uploads",
  retries: 3,
  timeout: 10_000,
});
```

Set `FILES_SDK_PROVIDER` (for example, `r2`) or pass `provider` directly. Provider credentials continue to come from each adapter's environment-variable conventions, and only the selected adapter is imported.

## File handles

Use `files.file(key)` when your application code works with the same object repeatedly:

```ts
const avatar = files.file("avatars/abc.png");

await avatar.upload(file, { contentType: "image/png" });

if (await avatar.exists()) {
  const meta = await avatar.head();
  const url = await avatar.url({ expiresIn: 300 });
}

await avatar.delete();
```

File handles are a thin layer over the same adapter methods, so adapters do not need to implement anything extra.

## What you get

- **One API across providers** — `upload`, `download`, `head`, `exists`, `delete`, `copy`, `move`, `list`/`listAll`, `search`, `url`, `signedUploadUrl`, `abortUpload`, plus `file(key)` for a key-scoped handle. The shape is the same on S3, GCS, Azure, Vercel Blob, the local filesystem, and consumer providers like Dropbox. `exists` returns `false` only when the provider reports `NotFound`; auth, permission, and transport failures still throw.
- **Web-standard I/O** — bodies are `Blob`, `File`, `ReadableStream`, `Uint8Array`, `ArrayBuffer`, or `string`. No provider-specific types leak into your code.
- **Escape hatch** — every adapter exposes its native client at `files.raw`, so provider-specific features are one property access away.
- **Tree-shakeable** — each adapter is a separate entry point. You only bundle what you import.

## Adapters

A growing catalog covering S3 and S3-compatible stores, the major cloud blob platforms, edge/serverless blob services, the local filesystem, and consumer file providers. See [files-sdk.dev](https://files-sdk.dev) for the current list and per-adapter setup.

## AI tools

A growing set of subpaths wrap a configured `Files` instance as ready-made tools for popular AI SDKs — currently the [Vercel AI SDK](https://ai-sdk.dev) (`files-sdk/ai-sdk`), OpenAI's [Responses API](https://platform.openai.com/docs/api-reference/responses) and [Agents SDK](https://openai.github.io/openai-agents-js/) (`files-sdk/openai`), and Anthropic's [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview) (`files-sdk/claude`). All share the same file operations and approval-gating defaults, so models can browse, read, and (optionally) mutate your bucket through the same unified surface as your application code. See [files-sdk.dev](https://files-sdk.dev) for the current list and per-SDK setup.

## Effect

`files-sdk/effect` bridges a `Files` instance into [Effect](https://effect.website) v4: a `Files` service provided by a `Layer`, operations that return `Effect`s and `Stream`s, failures typed as a `FilesError` whose `reason` is the SDK's error code, and fiber interruption that cancels the provider request. See [files-sdk.dev](https://files-sdk.dev/docs/integrations/effect) for setup.

## Live tests

Most tests mock the provider. A few `*.live.test.ts` suites exercise a real backend instead. They are **skipped by default** and only run with `LIVE_TESTS=1`; suites that need credentials also skip when those env vars are absent, so the default `bun test` stays fast, offline, and credential-free.

```sh
# fs needs no credentials — runs against a real temp dir.
LIVE_TESTS=1 bun test fs.live

# s3 needs a bucket + region + credentials.
LIVE_TESTS=1 S3_LIVE_BUCKET=my-bucket AWS_REGION=us-east-1 \
  AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... bun test s3.live
```

Live tests never run on `pull_request` from forks. In CI they run only when a maintainer triggers the `Live tests` workflow manually (`workflow_dispatch`) — typically against `main` after a PR has merged — with credentials from repo secrets.

## License

Files SDK is available under the [MIT License](https://github.com/haydenbleasel/files-sdk/blob/main/LICENSE). Keep the copyright and permission notices with copies or substantial portions of the software. The linked text is also available for older releases that omitted the license file.

See the [third-party notices](https://github.com/haydenbleasel/files-sdk/blob/main/THIRD-PARTY-NOTICES.md) for material in the repository and website. Separately installed dependencies and provider services have their own terms.
