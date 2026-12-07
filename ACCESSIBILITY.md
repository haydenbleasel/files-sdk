# Accessibility

Files SDK is a storage library, but people reach it through things they read and operate: the documentation at [files-sdk.dev](https://files-sdk.dev), the UI components we publish to the shadcn registry, and the `files` command-line tool. Everyone should be able to learn the SDK, build with it, and contribute to it, whether they use a keyboard, a screen reader, magnification, voice control, or reduced motion. Our components also end up inside other people's apps, so a barrier we ship becomes a barrier for their users too.

This document covers what we prioritize, what we ask of contributors, how to report a barrier, and what we know doesn't work well yet. If something has already got in your way, go straight to [Reporting accessibility issues](#reporting-accessibility-issues).

It applies to:

- **The docs site** (`apps/web`): reference docs, guides, and the homepage.
- **The UI components** (`apps/web/registry/files-sdk`): the React components you install with `npx shadcn add`, such as Dropzone, File Browser, Upload Progress, and Share Dialog.
- **The CLI and MCP server** (`packages/files-sdk/src/cli`): the `files` command.

The SDK itself, the gateways, and the `useFiles` hooks for React, Vue, and Svelte render no markup. When you build UI on the hooks, its accessibility is in your hands; the registry components are our worked example of doing it well.

## Priorities

Our target is [WCAG 2.2](https://www.w3.org/TR/WCAG22/) level AA for the docs site and the registry components. That's a goal we work toward, not a claim of conformance: the project hasn't been evaluated against it. We'll only claim conformance after an evaluation, and we'll say what was evaluated, when, how, and by whom.

In practice, we prioritize:

- **Keyboard.** Anything you can do with a mouse, you can do with a keyboard. The Dropzone is a real button that opens the file picker, menus and dialogs open, close, and return focus to where you were, and you can always see where focus is.
- **Screen readers.** Controls have names that say what they act on ("Actions for avatars/abc.png", not "More"). State is exposed: progress values, busy and selected states, which capabilities are supported. Things that change without you moving focus, like an upload finishing, failing, or being cancelled, are announced through a polite live region rather than by stealing focus.
- **Motion.** Movement on the site only runs when your system allows motion (`prefers-reduced-motion`). With reduced motion on, elements fade instead of moving, and no animation hides content that's already on screen or needs JavaScript to appear.
- **Not relying on color.** Status is shown in text or with an icon as well as color.
- **Plain language.** SDK errors carry a stable `code` (`NotFound`, `Unauthorized`, `Invalid`, and so on) and a short readable message, so you don't need to decode a provider's raw error. Docs explain what code does in prose and keep headings in order.
- **Terminal output.** The CLI prints JSON by default, with no color codes, spinners, or lines redrawn in place. `--no-json` switches to readable text, and `--verbose` progress for bulk commands is one plain line per file on stderr.

## Contributor expectations

If your change touches something people see or operate (a docs page, a registry component, the homepage, or CLI output), please:

- **Use native elements first.** `<button>` for actions, `<a>` for navigation, `<label>` for inputs. In the registry, build on the shadcn primitives the components already use (`button`, `dialog`, `dropdown-menu`, `input`, `progress`) instead of hand-rolling a menu or dialog.
- **Name every control.** A control's accessible name should include its visible text. When there are many of the same control, such as a button on every row, include what it acts on.
- **Announce, don't move focus.** Report results that arrive later (an upload completing, an error) through a polite live region.
- **Respect reduced motion.** Put new movement behind `prefers-reduced-motion: no-preference`, and make sure the content is there without the animation and without JavaScript.
- **Write accessible docs.** Keep heading levels in order and give meaningful images and diagrams a text alternative. Don't use an inline SVG `<title>` for that in a docs page, because Blume promotes it to the page title; use `role="img"` with `aria-label` instead.
- **Keep CLI output plain.** No meaning carried by color alone, and no output that redraws lines in place.

### What runs automatically

`bun run check` lints every `.tsx` and `.jsx` file, including the docs site and the registry, with the 36 `jsx-a11y` rules from Ultracite's React preset: alt text, labels on form controls, valid ARIA roles and properties, keyboard handlers on clickable elements, no positive `tabindex`, and more. It runs in the pre-commit hook and in CI's `check` job, and a violation fails both.

Lint has limits. It doesn't see `.astro` templates or the vendored primitives in `apps/web/components/ui`, and it can't tell whether a name makes sense or where focus lands after a dialog closes. Those need a person.

### Checking by hand

Before opening a PR with a user-facing change, try it the way someone relying on these tools would:

- Complete the task with only the keyboard: Tab, Shift+Tab, Enter, Space, Escape, and the arrow keys in menus. Focus should always be visible and land somewhere sensible.
- Spot-check with whatever screen reader you have: VoiceOver on macOS or iOS, NVDA on Windows, TalkBack on Android.
- Zoom to 200% and narrow the window to about 320 pixels wide. Nothing except code blocks should be cut off or need horizontal scrolling.
- Turn on reduced motion and check the change still makes sense.

In the PR description, say what you checked and how, for example: "Keyboard only in Firefox on Windows; NVDA announces the new button as 'Delete avatars/abc.png'." Screenshots or a short recording help but aren't required. If you couldn't test something, say so; that's useful too, and a maintainer can pick it up.

## Reporting accessibility issues

If something in the docs, the components, or the CLI gets in your way, please tell us. You don't need to know the cause, the WCAG criterion, or how to fix it.

[Open an issue](https://github.com/haydenbleasel/files-sdk/issues/new) and start the title with "Accessibility:". Reports are public issues only, like everything else in this open-source project, so anyone who hits the same barrier can find it and follow the fix. These details help, but they're all optional:

- What you were trying to do, like "upload a file with the Dropzone" or "find the R2 setup page"
- Where it happened: the page URL, the component, or the CLI command
- What happened, and what you expected to happen
- Your browser or terminal, operating system, and any assistive technology you use, with versions if you know them
- A screenshot or recording, if it's easy for you to make one

You never need to tell us about a disability or explain why you use a particular tool.

### Severity

A maintainer assigns severity when triaging; you don't need to pick one.

- **Critical**: You can't complete a core task, and there's no workaround. For example, the Dropzone can't be reached or activated from the keyboard, so you can't upload a file at all.
- **Serious**: You can complete the task, but only with real difficulty or by guessing. For example, Upload Progress doesn't announce that an upload failed, or a row of icon buttons all read as "button".
- **Moderate**: The task works but is slower or more confusing than it should be. For example, focus jumps to the top of the page when the Share Dialog closes.
- **Minor**: An annoyance that doesn't block anything. For example, a decorative logo is announced twice, or a docs page skips a heading level.

### How we respond

- We don't commit to a timeline for replies or fixes. Severity sets the order: critical and serious barriers come before feature work.
- We'll try to reproduce it, assign a severity, and tell you about any workaround in the meantime.
- Updates happen on the issue.
- When a fix is ready, we'll ask if you'd like to check it before we close the issue. You're welcome to say no.
- Fixes ship in a normal release, with a changeset that mentions your issue. Registry components are copied into your codebase, so to pick up a component fix, run its `npx shadcn add` command again.
- If the barrier comes from a dependency, such as Blume (the docs framework), shadcn/ui, Radix, or Base UI, we'll report it upstream, link that report from your issue, and work around it here where we can.

## Ownership and maintenance

Files SDK is maintained by [Hayden Bleasel](https://github.com/haydenbleasel), who is responsible for its accessibility: triaging reports, reviewing user-facing changes against the expectations above, and keeping this document accurate.

We review this document at least once a year, and whenever a major version ships or a new user-facing surface lands (a component, a framework binding, a new section of the site). If maintainership changes, the new owner is named here as part of the handover.

## Supported environments

**Docs site and registry components.** We aim to support current versions of Chrome, Edge, Firefox, and Safari on desktop, Safari on iOS, and Chrome on Android, with keyboard, mouse, and touch input. We design for screen readers (VoiceOver, NVDA, JAWS, TalkBack), browser zoom and screen magnification, and reduced motion.

So far, manual checks have been informal spot checks during development. We haven't recorded a matrix of browser and assistive technology combinations, so treat the list above as what we intend to support, not what we've verified. Reports from combinations we haven't mentioned are especially welcome.

**The CLI.** Any terminal that runs Node.js 22 or later. Nothing in the output depends on color or on lines being redrawn in place. The MCP server has no interface of its own: its tools return JSON to your AI client, and that client decides how to present it.

## Known limitations

- **No formal evaluation.** Nobody has audited the docs site or the components against WCAG, so there may be barriers we don't know about.
- **No automated accessibility tests.** The registry components and the docs site have no runtime accessibility tests, such as axe checks. Lint is the only automated check, and it doesn't cover `.astro` templates (most of the homepage) or the vendored primitives in `apps/web/components/ui`.
- **Components depend on your setup.** The registry components are built on whichever shadcn primitives your project uses (Radix or Base UI) and styled by your theme. Focus handling in dialogs and menus comes from that library, and color contrast comes from your theme's tokens, so we can't guarantee either in your app. If you customize the theme, check text contrast on muted and secondary colors.
- **English only.** The docs aren't translated.

Recent work, for context: the registry components got labelled per-row actions and form inputs, Upload Progress and Dropzone announce upload results through polite live regions, and the homepage's motion respects reduced motion. This is what we've fixed, not a sign that no barriers remain.

## Feedback and improvements

To suggest a change to this document or to how we handle accessibility, open an issue or a pull request that edits `ACCESSIBILITY.md`. If you've hit a barrier, use the [reporting process](#reporting-accessibility-issues) above so it gets triaged.

_Last reviewed: 6 December 2026._
