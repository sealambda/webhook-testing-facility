# Contributing

Thank you for helping. This repository follows the
[Sealambda contributing guide](https://github.com/sealambda/.github/blob/main/CONTRIBUTING.md)
for commits, pull requests and reviews. This page adds what is specific to WTF.

- **A bug or a feature:**
  [open an issue](https://github.com/sealambda/webhook-testing-facility/issues/new/choose).
  For a wrong verdict, attach the headers, the body and a test secret that
  reproduce it in the playground. Never post a real secret.
- **A vulnerability:** follow the [security policy](SECURITY.md).

Everyone who takes part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Set up

You need Node.js 22.19 or later and pnpm.
[Try it locally](README.md#try-it-locally) shows how to install the
dependencies, create `.dev.vars` and start the app.

`nix develop` gives the pinned toolchain: Node.js, pnpm, lefthook and the
linters. Run `lefthook install` in it once per clone to install the Git hooks.
The hooks need Nix.

## Commands

| Command              | What it does                                                                          |
| -------------------- | ------------------------------------------------------------------------------------- |
| `pnpm run dev`       | Starts the Worker and the inspector, and reloads on a change                          |
| `pnpm run check`     | Runs the type check, lint, knip and tests, as CI and the pre-push hook do             |
| `pnpm run typecheck` | Generates the types of the bindings, then checks the Worker, browser and Node.js code |
| `pnpm run lint`      | Checks format, lint and security rules with Biome                                     |
| `pnpm run format`    | Fixes what Biome can fix                                                              |
| `pnpm run knip`      | Finds unused files, exports and dependencies                                          |
| `pnpm run test`      | Builds, then tests the verifier, the inspector in jsdom and the Worker in `workerd`   |
| `nix flake check`    | Checks Markdown, links, spelling, workflows and Nix files                             |
| `nix fmt`            | Formats Markdown, Nix and workflow files                                              |

## Rules for a change

- [Security invariants](SECURITY.md#security-invariants) lists what a change
  must not break.
- `src/verify/` stays free of dependencies and of `node:` imports, because it
  also runs in the browser.
- A new diagnostic code needs a test in `src/verify/vectors.test.ts`, a title in
  `web/src/report.tsx` and a row in
  [Diagnostics](docs/reference/diagnostics.md).
- A new variable needs a type in `src/env.d.ts` and a row in
  [Configuration](docs/reference/configuration.md).

## Interface components

The components in `web/src/components/ui/` come from
[shadcn/ui](https://ui.shadcn.com), preset `b6t6A7bOs`. Add one with
`pnpm dlx shadcn@latest add <name>`.

The Content Security Policy blocks a component that injects a `<style>` element,
such as the shadcn Select and ScrollArea. The development server does not send
the policy, so test a new component, or a change to `web/public/_headers`, with:

```bash
pnpm run build && pnpm exec wrangler dev
```
