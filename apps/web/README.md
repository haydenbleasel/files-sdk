# Files SDK — website & docs

The marketing site and documentation for [Files SDK](https://github.com/haydenbleasel/files-sdk), built with [Blume](https://useblume.dev) (a markdown-first docs framework on Astro). Cloudflare Workers serves the prerendered pages, assistant and documentation MCP server.

## Development

```bash
bun install        # from the repo root
bun run dev        # from apps/web — builds the shadcn registry, then runs `blume dev`
```

Open [http://localhost:4321](http://localhost:4321).

- **Docs** live in `docs/` as Markdown/MDX. Navigation is derived from the file tree; `meta.ts` files order each group, and parenthesized `(group)/` folders add sidebar sections without a URL segment. Docs serve under `/docs/*`; the marketing homepage owns `/`.
- **Landing page** is `pages/index.astro` (+ `components/home/*.astro`), static Astro with no islands. Code samples go through `components/home/code-block.astro` (the small tokenizer in `lib/code.ts`), not Shiki, so they carry the brand's highlighted lines.
- **Brand** is ink on paper with one highlighter lime, and the dog-ear (a folded page corner) as the only graphic device: the logo, the primary button, and every card. `theme.css` defines the colors, the `dog-ear` utility, and each landing page's corner color (highlighter for home/SDK, coral for plugins, sky for UI, lilac for CLI/MCP, sun for AI). Fonts are Funnel Display, Funnel Sans and Geist Mono (`theme.fonts` in `blume.config.ts`). The logo is the dog-ear with a gap between the fold and the page (all ink on light, lime fold on dark), locked up with the "Files SDK" wordmark centered on it: `public/logo-{light,dark}.svg`, wordmark outlined to paths. `public/icon{,-dark}.svg` is the mark alone (favicon and social cards).
- **Sponsored providers** are the ones whose company sponsors Files SDK on GitHub (currently Cloudflare, so R2). `lib/recommended.ts` drives the homepage's "Sponsored adapters" list (with its "Sponsor Files SDK" sponsor link) above "Other adapters"; the docs are marked by hand with `sidebar.badge: Sponsored` and a `:::tip[Sponsored adapter]` callout on the adapter page, plus the mention in `docs/index.mdx`. Update all of them together.
- **Config** is `blume.config.ts`; theme overrides are in `theme.css`.
- **Component registry** — the shadcn UI components live in `registry/files-sdk/`; `scripts/build-registry.ts` emits `public/r/*.json` (a prebuild step) so `npx shadcn add <site>/r/<name>.json` works. Component previews render against a `lib/demo-files.ts` mock (no live gateway).
- **Changelog** at `/changelog` is generated from the repo's GitHub releases (see `content.sources` in `blume.config.ts`).

## Build

```bash
bun run build      # build the registry, site, Worker and browser license notices
bun run preview    # serve the built Worker locally
```

While `bun run dev` is running, `blume build` refuses to touch its runtime; `bunx blume build --isolated` verifies into `.blume-verify/` instead, but skips the deploy artifacts (Worker name, rate limiting binding, Markdown-negotiation wrapper, `.wrangler/deploy/`), so deploy only from a real build.

## Deploy (Cloudflare Workers)

The site is a Blume `cloudflare()` **server** build so the docs assistant's `POST /api/ask` route can run. Prerendered pages ship as static assets in `dist/client`; the Worker in `dist/server` answers every page request first (for `Accept: text/markdown` negotiation and the redirects, which live in `redirects` in `blume.config.ts` because Cloudflare never consults a `_redirects` file once the Worker runs first). `wrangler.jsonc` is the base config Blume merges into `dist/server/wrangler.json`; `wrangler deploy` follows `.wrangler/deploy/config.json` to it. The `/r/*` CORS headers live in `public/_headers`, which still applies.

The assistant answers with OpenAI (`gpt-6-luna`) and needs `OPENAI_API_KEY`: in `.env.local` for `blume dev`, and as a Worker secret in production (`bunx wrangler secret put OPENAI_API_KEY`). Without it `/api/ask` answers `503`. Questions are rate limited with Workers rate limiting (10 per minute per reader, per location).

```bash
bun run build      # dist/ + .wrangler/deploy/
bun run deploy     # wrangler deploy (needs CLOUDFLARE_API_TOKEN or `wrangler login`)
```

Deploys run from GitHub Actions (`.github/workflows/deploy.yml`) after each npm release (called from `release.yml`, so the changelog picks up the new GitHub release) or manually via `workflow_dispatch`; plain pushes to `main` don't deploy. The workflow needs two repository secrets, `CLOUDFLARE_API_TOKEN` (Workers Scripts, Workers Routes, DNS and SSL edit) and `CLOUDFLARE_ACCOUNT_ID`. The changelog fetch uses the workflow's own `GITHUB_TOKEN`. Web Analytics is Cloudflare's automatic zone-level injection, so nothing is configured in the build.

## Privacy and third-party notices

The assistant sends recent chat messages and attached code to OpenAI. Keep `ai.assistant.disclosure` in [blume.config.ts](blume.config.ts) and the [privacy page](pages/privacy.astro) in sync with the deployed configuration. The OpenAI provider sets `store: false`. Blume logs the HTTP status when a provider request fails.

Blume publishes [browser license notices](https://files-sdk.dev/third-party-notices.txt) and, with `licenseInventory: true`, a [JSON inventory](https://files-sdk.dev/third-party-licenses.json). Leave Vite’s `build.license` unset so Blume can collect client dependencies. [build-registry.ts](scripts/build-registry.ts) writes the [project-specific credits](../../THIRD-PARTY-NOTICES.md) to `public/third-party-notices.txt` before Blume merges them into the final notices. Edit the source credits or the script to change this generated file.

The registry includes the MIT notice inside each installable component. The skill is available as [Markdown](https://files-sdk.dev/skill.md) or as an [archive with references](https://files-sdk.dev/.well-known/agent-skills/files-sdk.tar.gz). [check-distribution.ts](scripts/check-distribution.ts) checks the downloads, browser notices, footer links and assistant privacy settings after each production build.
