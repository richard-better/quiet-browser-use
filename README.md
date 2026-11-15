# Quiet Browser Use

The browser that Quiet's assistant works in, being extracted into its own package.

This repository starts as a verbatim copy of Quiet's browser packages and every internal package
they import, taken from the Quiet monorepo at the revision in `.source-revision`. Nothing in
`packages/` has been changed yet. The plan and the interface audit live in Quiet's
`.plans/2026-11-15-browser-open-source/`.

## Benchmark

`evals/` runs the same browser tasks through Quiet's browser and competing browser agents on
one model and grades them alike; see [`evals/README.md`](evals/README.md).

## Develop

```sh
mise exec -- bun install
cd packages/browser
mise exec -- bun run test           # hermetic tests
mise exec -- bun run test:library   # drives a local Chromium
```
