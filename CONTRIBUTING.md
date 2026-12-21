# Contributing

Thank you for helping. A bug report or an idea is as welcome as code: open an issue with one of [the forms](https://github.com/JayGadhia1/depthchart/issues/new/choose), or run `depthchart feedback`. A security problem goes in a private report instead, as [SECURITY.md](SECURITY.md) says.

## Setup

Node 22 or later and [pnpm](https://pnpm.io).

```sh
pnpm install
pnpm test          # needs no key: everything runs against the fake provider
pnpm typecheck
pnpm test:build    # builds, then checks the built UI and server
```

To see it work, run the demo, which needs no key either: `pnpm build`, then `pnpm depthchart demo`. To see its parts, run `pnpm demo:fake` in one terminal, and `pnpm demo:calls` and `pnpm demo:replay` in another (the [guide's demo section](docs/guide.md#try-the-demo) says more).

## The rules

- **The fake provider and made-up keys only, in tests.** `src/demo/fake.ts` answers as OpenAI, Anthropic and Google would, on `127.0.0.1`. A test makes up its keys, for example from random bytes, and never reads them from your environment.
- **Never a real key**, in a test, a fixture, a recording, an issue or a commit. Nothing in this repository needs one.
- **Tests first.** Write the test that shows the bug or the new behaviour, see it fail, then make it pass. `pnpm typecheck` and `pnpm test` pass before a change is done.
- **Keep the design.** Rows, not tiles; quiet text; terse labels. [docs/brand.md](docs/brand.md) has the rules.
- **Nothing leaves the machine** but the calls the user's app makes and the replays they confirm. No telemetry, no update check, nothing loaded from another origin.

## Pull requests

1. Fork the repository and make a branch from `main`.
2. Make the change, with its tests, in small commits whose messages say what changed and why.
3. Say what a user would notice in [CHANGELOG.md](CHANGELOG.md), under a heading for the next version.
4. Open a pull request against `main`: what it changes, why, and how you checked it. Link the issue it closes, if there is one.
