<img src="ui/public/favicon.svg" alt="" width="48" height="48">

# Depth Chart

Depth Chart is a free, local tool for developers whose apps call language models. It records the model calls your app really makes, then replays them on other models, so you can see what switching would change (the answers, the cost, the time) before you switch.

It sits between your app and the provider, saves every call as a plain file in your project, groups the calls by the prompt they came from, and shows them in a browser tab. For each prompt it keeps a depth chart: the model your app uses today (the starter) and every model you tried in its place, closest answers first.

![Depth Chart 0.3.0 on a real run: the list of two prompts; the classify prompt's Models tab, where claude-sonnet-5-5, claude-haiku-5-5 and claude-opus-5-5 replayed again are ranked against the recorded claude-opus-5-5, each with 0 of 4 answers the same, first lines matching in 12 of 12, and Haiku 98% cheaper per 1,000 calls; the Replay dialog's estimate for those three models, 12 requests to api.anthropic.com for about $0.008; and the run's grid with Haiku's answer beside the recorded one, the same intent label and the reason's changed words marked.](docs/media/demo.gif)

<sub>A real run on 20 December 2026: a sample support bot's 7 calls, recorded on Claude Opus 5.5 and replayed on Sonnet 5.5, Haiku 5.5 and Opus 5.5 itself, for about $0.04 in all. The tickets are made up.</sub>

Website: https://depthchart.dev

[![CI](https://github.com/JayGadhia1/depthchart/actions/workflows/ci.yml/badge.svg)](https://github.com/JayGadhia1/depthchart/actions/workflows/ci.yml)

## Quick start

Try it first, without a key or an app: `npm i -g depthchart-cli && depthchart demo`. See [Try the demo](#try-the-demo).

1. **Install it** (Node 22 or later): `npm i -g depthchart-cli`. See [Install](#install).
2. **Record.** In your project's folder, start your app through Depth Chart, with the command you use to start it:

   ```sh
   depthchart run -- npm start
   ```

   Use your app as usual. Its model calls go on to the provider as before, with your own key, and Depth Chart keeps a copy of each. Your app's library must read `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`, as the official SDKs do: see [What each library needs](#what-each-library-needs).
3. **Open the app.** `run` prints its address (`UI: http://127.0.0.1:4664`) but does not open the browser; open it while your command runs. Later, `depthchart` in the same folder opens it again. Each prompt your app sent is listed with its calls.
4. **Replay a prompt.** Open a prompt, press Replay, choose up to three models, and press Estimate. Read the estimate (requests, tokens, cost, the most it can cost), then press Run. A replay sends real requests, billed to your own key for each provider: set `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `GOOGLE_GENERATIVE_AI_API_KEY` before starting Depth Chart, or paste the key into the dialog.
5. **Read the result.** The run's page shows your calls down and the models across, each answer marked the same, differs, flagged or failed, with the cost per 1,000 calls and the median time beside the starter's. Select a cell to see the two answers side by side with the changed words marked. The prompt's Models tab ranks every model tried on it, closest answers first.

## What each library needs

`depthchart run` sets the variables in the second column for your command. To run Depth Chart on its own instead (`depthchart`, default port 4664), set them yourself. Use `127.0.0.1` or `localhost`; any other host name is refused with 403.

| Library | Reads | Set it to | `depthchart run` |
|---|---|---|---|
| openai, Node and Python | `OPENAI_BASE_URL` | `http://127.0.0.1:4664/openai/v1` (`…/openai` also works) | works |
| @anthropic-ai/sdk, anthropic (Python) | `ANTHROPIC_BASE_URL` | `http://127.0.0.1:4664/anthropic` (`…/anthropic/v1` also works) | works |
| Vercel AI SDK `@ai-sdk/openai` (`openai()` and `openai.chat()`) | `OPENAI_BASE_URL` | `http://127.0.0.1:4664/openai/v1` | works |
| Vercel AI SDK `@ai-sdk/anthropic` | `ANTHROPIC_BASE_URL` | `http://127.0.0.1:4664/anthropic` | works |
| LangChain `@langchain/openai` | `OPENAI_API_BASE`, then `OPENAI_BASE_URL` | `http://127.0.0.1:4664/openai/v1` | works; run sets both |
| LangChain `@langchain/anthropic` | `ANTHROPIC_API_URL`, then `ANTHROPIC_BASE_URL` | `http://127.0.0.1:4664/anthropic` | works; run sets both |
| Any library given `baseURL` in code | nothing | the same values in code | run cannot reach it: read the variable in code |

The base URLs work with or without `/v1`: `…/openai` and `…/openai/v1`, `…/anthropic` and `…/anthropic/v1` all reach the same endpoints. An app pointed at the wrong address gets a 404 whose message says which variable to set.

## Install

Depth Chart needs Node 22 or later.

```sh
npm i -g depthchart-cli
depthchart --version
```

The package is `depthchart-cli`; the command it installs is `depthchart`. `npm i -g` is short for `npm install --global`. Install it this way.

To try it without installing, run `npx` from your home folder and name the project with `--dir`, never from inside a project: inside a folder, `npx` prefers a `depthchart-cli` that the folder's own `node_modules` holds, so a repository you cloned could run its own code in its place.

```sh
cd ~ && npx depthchart-cli@0.3.1 --dir /path/to/your/project
```

Never run `npx depthchart-cli` inside a repository you do not trust.

## How it works, in brief

The [guide](docs/guide.md) has every detail; this is what a newcomer needs.

- **Recording.** Depth Chart records OpenAI Chat Completions, OpenAI Responses and Anthropic Messages, as plain JSON files in `.depthchart/`, a folder that keeps itself out of git. Your app gets exactly the response the provider sent, streaming included; if recording a call fails, the call itself still succeeds. While it runs, the terminal gets one line for each kind of problem (an upstream it cannot reach, a broken stream, a folder it cannot write, a path it does not forward).
- **Grouping.** Calls are grouped by the prompt they came from: by the system prompt when it is long enough to say which prompt it is, otherwise by the first user message. A prompt is named after the first sentence of its instructions; rename it in the browser. To name a prompt yourself, send the header `x-depthchart-prompt: <name>` with its calls. See [How grouping works](docs/guide.md#how-grouping-works).
- **Replay and the estimate.** A replay sends real requests, billed to your own provider accounts, to up to three models at a time (and, ticked by default, to the starter itself again, as a baseline). Nothing is sent before you confirm an estimate: the requests, tokens and cost per model, where each provider's requests go, and the most it could cost if every answer ran to its output limit, with the rest of the fine print folded under "How this is estimated". A run sends exactly the calls the estimate counted and never more requests than its cap (200 by default), retries included. A call converted to another provider's format carries what it can, and the answer notes what it could not. See [Replay and the estimate](docs/guide.md#replay-and-the-estimate).
- **Comparing.** Each answer is counted the same as the recorded one, differs, flagged (invalid JSON, a different tool call, refused, cut off, empty, much longer or shorter) or failed. The Compare menu can compare a prompt's answers on the whole answer, the first line, JSON fields or tool calls, and changing it sends nothing.
- **Folders you did not record.** Every call Depth Chart records is sealed with a key kept in your own config folder, never in the project. A recording without this machine's seal, such as one a cloned repository committed, is marked "not recorded here", costed cautiously, and left out of replays unless you include it. **Upgrading from 0.2:** recordings made by 0.2 have no seal; if this machine recorded them, press Trust them on the app's Status page, or stop Depth Chart and run `depthchart trust`. Your prompts, their names and their runs come back when you do. See [Kept cases and trust](docs/guide.md#kept-cases-and-trust).
- **Stopping.** Ctrl+C stops `depthchart` once what it was writing is saved (a second Ctrl+C stops it at once). An app still pointed at it then fails with its library's connection error: unset `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL`, or start Depth Chart again. Depth Chart says so as it stops.

## Try the demo

No API key, no app, no real model, nothing billed. With Node 22 or later:

```sh
npm i -g depthchart-cli
depthchart demo
```

It starts a fake model provider on this machine, sends a sample app's 19 calls through Depth Chart, and opens the app on its six prompts. Open a prompt, press Replay, pick up to three models, press Estimate, then Run. Every page says "Demo: fake models, made-up prices": the models are fake, their prices made up, and the demo reads no key or provider address from your shell. Ctrl+C stops it and says where its recordings are.

The [guide](docs/guide.md#try-the-demo) describes the fake models, what the demo can reach, and the route through a copy of this repository for contributors (`pnpm demo:fake`, `pnpm demo:calls`, `pnpm demo:replay`).

## Command line

`depthchart --help` prints every command with its options; `depthchart <command> --help` prints one. [cli.md](docs/cli.md) has every option.

| Command | What it does |
|---|---|
| `depthchart [start]` | Records the calls your app sends through Depth Chart and shows them in your browser. |
| `depthchart run [options] -- <command...>` | Runs the command with the base URL variables pointing at Depth Chart, records its calls, and exits with the command's exit code. |
| `depthchart demo [--dir <path>] [--port <n>] [--no-open]` | Tries the whole flow with a fake provider and a sample app's calls: no key, nothing billed. See [Try the demo](#try-the-demo). |
| `depthchart status [--dir <path>] [--json]` | The version, whether Depth Chart is running for the folder and where, and what is stored there. |
| `depthchart groups [--dir <path>] [--json]` | The prompts recorded. |
| `depthchart calls <prompt> [--dir <path>] [--json]` | The calls of one prompt, by its id, its name, or the start of its name. |
| `depthchart replay <prompt> --on <provider:model> [options]` | Replays the prompt's calls on one to three models, after printing the estimate and asking, then prints the depth chart. |
| `depthchart trust [--dir <path>] [--yes]` | Seals the folder's recordings an earlier version made on this machine, after saying how many and asking. |
| `depthchart feedback [--bug \| --idea \| --model]` | Prints the address of a new GitHub issue and opens it in your browser, filled in with the Depth Chart version and, for a bug, your OS's name and release and your Node version; nothing else. See [Feedback and support](#feedback-and-support). |
| `depthchart --version` | Prints the version. |

On Windows, `run` starts `npm`, `pnpm` and other `.cmd` programs, and Ctrl+C works as Windows' console does: see [windows.md](docs/windows.md).

## Privacy and safety

- **Local only.** Depth Chart listens on `127.0.0.1` and sends nothing except your app's calls to the provider you configured, and the replays you confirm. No account, no telemetry, no update check.
- **Keys are never stored.** Your app's key passes through to the provider and is not written to disk or to a log. A replay key is read from the environment or held in memory for the session, and goes only to the address configured for its provider. A key, or a credential in a header or a request body, quoted back by a provider is replaced with `REDACTED` in what is stored, whole or in pieces.
- **Recordings can contain user data.** A recording holds the request body and the response as sent, keys aside. Recordings stay out of git unless you keep a call as a test case, which moves it to `depthchart/cases/`, a folder meant to be committed.
- **Web pages cannot reach it.** The app's API needs a per-session token and refuses other origins; the proxy refuses requests that come from a browser.
- **A development tool.** Do not put it in front of production traffic, and run it only on a machine whose users and processes you trust.

The [guide](docs/guide.md#privacy-and-safety) says exactly what is scrubbed and stored, and [limits.md](docs/limits.md) what Depth Chart does not do.

## More

- [depthchart.dev/docs](https://depthchart.dev/docs): the quick start and everything below, as a website.
- [docs/guide.md](docs/guide.md): recording, the app, grouping, replay and the estimate, prices, kept cases and trust, what is stored, privacy.
- [docs/cli.md](docs/cli.md): every command and option, stopping, one server per folder.
- [docs/windows.md](docs/windows.md): `depthchart run` on Windows.
- [docs/limits.md](docs/limits.md): known limits.
- [CHANGELOG.md](CHANGELOG.md): what changed in each version.

## Development

```sh
pnpm test          # unit and integration tests; uses the fake provider, needs no key
pnpm typecheck
pnpm test:build    # builds, then checks the built UI and server
pnpm site:docs     # makes the docs pages in site/docs/ from docs/*.md and this README; run it after changing them
pnpm site:check    # builds the landing page's image and checks what it serves; needs Docker
```

The look is in [docs/brand.md](docs/brand.md). The landing page is in `site/`; [site/README.md](site/README.md) says how it is built and served. [CONTRIBUTING.md](CONTRIBUTING.md) has the rules for a change.

## Feedback and support

- **A bug, an idea, or a model to support:** open an issue with one of [the forms](https://github.com/JayGadhia1/depthchart/issues/new/choose), or run `depthchart feedback` (`--idea` for a feature, `--model` for a model or provider). It prints the address of the bug form, or the one you chose, and opens it in your browser, filled in with the Depth Chart version and, for a bug, your OS's name and release and your Node version. Nothing else goes in it. The command sends nothing itself. It opens GitHub's form in your browser, so GitHub sees what the address holds (the version and, for a bug, the OS and Node version); nothing is posted until you submit it. `--no-open` prints the address only. The Feedback link at the right of the app's status bar opens the bug form with the version, which GitHub likewise sees.
- **A question:** ask in [Discussions](https://github.com/JayGadhia1/depthchart/discussions/categories/q-a).
- **A security problem:** report it privately, as [SECURITY.md](SECURITY.md) says, never in a public issue. For anything else that should not be public, email jay@depthchart.dev.

Never paste an API key into an issue or a discussion, and paste only prompts or recordings you are free to share. Depth Chart never needs your key to debug.

A paid add-on for teams is planned; say what you would want from it: https://github.com/JayGadhia1/depthchart/discussions/1

## Licence

MIT. The browser UI bundles React and the Inter and JetBrains Mono fonts; their licences are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
