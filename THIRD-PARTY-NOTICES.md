# Third-party notices

Files SDK is distributed under the [MIT license](LICENSE). Third-party material retains its own terms. Keep the applicable notices with any copies of that material.

## Website and component registry

[Blume](https://github.com/haydenbleasel/blume) publishes [the site's license notices](https://files-sdk.dev/third-party-notices.txt) and a [browser dependency inventory](https://files-sdk.dev/third-party-licenses.json) with each build. The [registry build](apps/web/scripts/build-registry.ts) supplies additional credits for copied UI code, CSS and font metadata.

- The [UI primitives](apps/web/components/ui) and [state variants](apps/web/theme.css) adapt [shadcn/ui](https://github.com/shadcn-ui/ui) for the docs theme and component previews. See [shadcn's MIT notice](licenses/shadcn.txt).
- [Lucide](https://lucide.dev/license) supplies icons, including designs derived from Feather. See the [ISC and MIT notices](licenses/lucide.txt). The build also carries Blume's notices for inline icons.
- [Funnel Sans and Funnel Display](https://github.com/Dicotype/Funnel) and [Geist Mono](https://github.com/vercel/geist-font) use the [SIL Open Font License 1.1](licenses/fonts.txt).
- The stylesheet includes [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss) and [tw-animate-css](https://github.com/Wombosvideo/tw-animate-css). Their MIT texts come from the installed packages.
- The browser build bundles and minifies modules, including Orama, class-variance-authority and DOMPurify. We use the [Apache 2.0](licenses/Apache-2.0.txt) option for [DOMPurify](https://github.com/cure53/DOMPurify). Blume supplies the [upstream MIT notice](https://github.com/theKashey/react-remove-scroll-bar/blob/master/LICENSE) for react-remove-scroll-bar versions that omit it.

The [registry](apps/web/registry/files-sdk) distributes Files SDK components with an embedded MIT notice. The shadcn CLI installs their dependencies separately. The [agent skill](skills/files-sdk/SKILL.md) includes its own copy of the project license.

## Event fixtures

See the [event fixture notices](packages/files-sdk/test/fixtures/events/NOTICE.md) for original sources, provider-specific terms and changes to test data. The test corpus stays outside the npm package.

## Repository tooling and community files

- The [oxfmt patch](patches/oxfmt@0.82.0.patch) changes how [oxfmt](https://github.com/oxc-project/oxc) formats MDX callout fences. See its [MIT notice](licenses/oxfmt.txt).
- The [code of conduct](.github/CODE_OF_CONDUCT.md#attribution) adapts the [Contributor Covenant 2.0](https://www.contributor-covenant.org/version/2/0/code_of_conduct.html) with project-specific contact details.
