<img src="ui/public/favicon.svg" alt="" width="48" height="48">

# Depth Chart

Depth Chart is a free, local tool for developers whose apps call language models. It records the model calls your app really makes, then replays them on other models, so you can see what switching would change (the answers, the cost, the time) before you switch.

It sits between your app and the provider, saves every call as a plain file in your project, groups the calls by the prompt they came from, and shows them in a browser tab. For each prompt it keeps a depth chart: the model your app uses today (the starter) and every model you tried in its place, closest answers first.

![Depth Chart replaying one prompt's recorded calls on other models: the list of prompts, the models ranked against the one the app uses, the cost estimate shown before anything is sent, and the answers side by side with changed words marked. Recorded with the demo's fake models and made-up prices.](docs/media/demo.gif)

<sub>The demo, on a fake provider with made-up prices. Nothing is billed.</sub>

Website: https://depthchart.dev

[![CI](https://github.com/JayGadhia1/depthchart/actions/workflows/ci.yml/badge.svg)](https://github.com/JayGadhia1/depthchart/actions/workflows/ci.yml)

## Install

Depth Chart needs Node 22 or later.

```sh
npm i -g depthchart-cli
depthchart --version
```

The package is `depthchart-cli`; the command it installs is `depthchart`. `npm i -g` is short for `npm install --global`. To use Depth Chart without installing it, write `npx depthchart-cli` where this README says `depthchart`:

```sh
npx depthchart-cli --help
```

Then, in your project's folder, see [Use it with your own app](#use-it-with-your-own-app). The demo below runs from a copy of this repository instead.

## The 60-second demo

No API key, no real model, nothing billed. In a copy of [this repository](https://github.com/JayGadhia1/depthchart), with Node 22 or later and [pnpm](https://pnpm.io):

```sh
git clone https://github.com/JayGadhia1/depthchart.git
cd depthchart
pnpm install
pnpm build
pnpm demo:fake        # terminal 1: a fake model provider, and Depth Chart pointed at it
```

Then, in a second terminal:

```sh
pnpm demo:calls       # a sample app sends 19 calls through Depth Chart
pnpm demo:replay      # replays one of its prompts on two fake models
```

`pnpm demo:calls` runs the sample app in `examples/support-bot`: six made-up prompts for an outdoor gear shop, 19 calls in all, made with the official OpenAI and Anthropic SDKs. They appear in the browser as they happen, grouped into six prompts.

`pnpm demo:replay` takes the prompt that extracts invoice fields as JSON and replays its three calls on `fake-terse` and `fake-json-broken`. It first prints the estimate (requests, tokens, cost, the most requests it can send with retries) and where the requests will go, and asks before it sends anything. Answer `y`, and it ends with the depth chart:

```
MODEL                    COST / 1K CALLS  MEDIAN TIME  SAME  DIFFERS  FLAGGED  FAILED
fake-small (recorded)              $0.20       404 ms     -        -        -       -
openai:fake-terse                  $0.10       257 ms     3        0        0       0
openai:fake-json-broken            $0.05       354 ms     0        0        3       0
```

`fake-terse` cuts each answer to its first six words; these JSON answers are short enough to come through whole, so all three are the same. `fake-json-broken` drops the last character of every answer that was asked to be JSON, so all three are flagged as invalid JSON.

The demo uses made-up prices for its fake models (`examples/support-bot/depthchart/prices.json`), so its estimates and tables show costs. They are not the price of any real model. Since they come from the project's own file and Depth Chart has no price of its own to check them against, the estimate says "not checked" beside each.

`pnpm demo:fake` also prints the same replay as a command for the built CLI, with the fake provider's address in it, ready to copy.

### The fake models

The fake provider answers like OpenAI, Anthropic and Google, and changes its answer by the model's name. A name can carry several, as in `fake-terse-slow`. Started by `pnpm demo:fake`, each model also takes a fixed time to answer, so the demo's speeds compare as real models' would; the test suite's fake answers at once.

| Model | What it does | Time to answer in the demo |
|---|---|---|
| `fake-small` | The normal answer, the one the sample app records | 400 ms |
| `fake-terse` | Keeps the first six words of the answer | 250 ms |
| `fake-wordy` | Gives the answer three times | 900 ms |
| `fake-json-broken` | Drops the last character of an answer that was asked to be JSON | 350 ms |
| `fake-other-tool` | Calls a tool named `other_tool` instead of the one it was offered | 450 ms |
| `fake-slow` | Waits 300 ms longer before answering | 300 ms more |
| `fake-flaky` | Answers every third request to it with a 500 error. A replay tries a failed request again, so these come back as answers, not failures | 400 ms |

Try others with `pnpm demo:replay "<prompt name>" --on <provider:model> --on …`, for example `pnpm demo:replay "You help customers of Acme Outdoor" --on anthropic:fake-other-tool`. The prompt names are in the browser and in `node dist/cli.js groups --dir examples/support-bot`.

### What the demo can reach

Only the fake provider, on `127.0.0.1:4663`. `pnpm demo:fake` gives Depth Chart a made-up key for OpenAI, Anthropic and Google, and points all three at the fake, Google included; `pnpm demo:replay` does the same for its replay. Neither reads a key or an address from your shell, and neither accepts a flag that could point it elsewhere. The sample app, without the variables described under [Limits](#limits), sends a placeholder key only to this machine. If port 4663 is taken, set `DEPTHCHART_FAKE_PORT` to another port for both `demo:fake` and `demo:replay`.

### In the browser

`pnpm demo:fake` opens Depth Chart at `http://127.0.0.1:4664`.

- **All prompts** lists every prompt: the model it uses (the starter), the closest other model tried on it with how many answers were the same, its calls, its kept test cases, and when it was last called.
- **A prompt** has three tabs. **Models** is the depth chart: the starter first, then each model tried, closest answers first, with how many answers were the same, differ or are flagged, the cost per 1,000 calls and the median time, each with its difference from the starter's. Two median times within 50 ms of each other get no percentage, and a cost difference that rests on estimated token counts says so when you point at it. **Calls** lists the recorded calls; select one to see its request, its answer and its details, and to keep it as a test case. **Runs** lists the replays of this prompt.
- **Replay** (on a prompt's page, or "Replay on another model" under the depth chart) opens a dialog: choose up to three models and which calls, press Estimate, read the estimate, then Run. In the demo every key is already set and every model goes to the fake.
- **A run** shows calls down and models across, each cell saying same, differs, flagged, failed or not measured. Select a cell to see the recorded answer and the replayed one side by side, with the changed words marked, and under the replayed one what could not be carried over to that model, what Depth Chart set itself (such as an output limit Anthropic needs), and what the library that sends to it changed. Where two models share an id (`fake-small` recorded, `fake-small` on Google), the provider is shown beside it, here and in the command line's chart. A run whose prompt was deleted is named "Deleted prompt", and its page says so.
- **Status** shows what Depth Chart has seen since it started: where calls go, how many failed, and the last error with when it happened; where each key comes from (never the key); what is stored; and recent notices.

A replay started from the command line appears in an open browser within about 2 seconds, and so does its end.

The bar along the bottom shows whether Depth Chart is recording (click it to pause), its address, the calls recorded, the size on disk, where calls are sent and the version.

## Use it with your own app

Install Depth Chart first: see [Install](#install).

### Record

In your project's folder, start your app through Depth Chart:

```sh
depthchart run -- npm start
```

`run` starts Depth Chart, runs your command with `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` pointing at it, and stops when your command does. The official OpenAI and Anthropic SDKs read those two variables. Calls go on to wherever they would have gone without Depth Chart: the address your app's own `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` named, or the provider's. Your API key stays in your app and passes through. When the command ends, `run` says how many calls it recorded ("1 call recorded."), or "No calls recorded: check that your app uses OPENAI_BASE_URL or ANTHROPIC_BASE_URL.", and exits with the command's own exit code.

Or keep Depth Chart running on its own and point your app at it:

```sh
depthchart                # in your project's folder; opens the browser
```

```sh
OPENAI_BASE_URL=http://127.0.0.1:4664/openai/v1
ANTHROPIC_BASE_URL=http://127.0.0.1:4664/anthropic
```

Use your app as usual. Each call appears in the browser as it happens. Your app gets exactly the response the provider sent, streaming included, and if recording a call fails, the call itself still succeeds.

### Replay with your own keys

**A replay sends real requests, billed to your own provider accounts.** Depth Chart shows the estimate first and sends nothing until you confirm it. The estimate gives:

- how many requests each model gets, its tokens, and its cost where a price is known;
- where each provider's requests will go;
- the most it could cost if every answer ran to its output limit, or that a call sets no limit, so nothing bounds the cost short of the model's own maximum. When no provider's count vouches for a call's tokens (a kept case, or a recording made here with no counts of its own), this worst case counts each byte of the request's text as a token, with allowances for its images and tools, and each PDF at the most pages a provider accepts (600, or 1,000 for Google), and says how much of it the PDFs make up. It also prices what an Anthropic request asks for above the base rate: a cache write (2x the input rate for an hour, 1.25x for five minutes), US-only inference (1.1x on Claude 4.6 and later models, and on any model Depth Chart does not know; Claude Haiku 4.5 rejects it), and 1,000 tokens for each reasoning item stored with the provider; and Claude Haiku 5.5's higher prices for a call whose prompt may be over 100,000 tokens (see [Prices](#prices)). A line under the estimate says each of these;
- the most requests the run can send with retries: a request answered with a 429, 500, 502, 503 or 529, or whose connection fails before any answer, is tried up to twice more;
- where its counts are not the recorded ones: calls from kept cases (which a repository can carry), calls whose request holds more tokens than were recorded (the request is counted instead), and images and documents it had to assume (see [Limits](#limits)).

Counts Depth Chart estimated itself are marked `~`.

In the browser, open a prompt and press Replay. A key comes from the environment Depth Chart was started in, or you paste it into the dialog, where it is held in memory for this session only. A run started in the browser keeps going if you close the tab, as a run from the command line does; its page says so beside Cancel, and Cancel stops it. Requests already on their way when you cancel are sent and may be billed, but their answers are not kept; the run's page says how many.

From the command line, with the key in the environment:

```sh
export OPENAI_API_KEY=...
depthchart replay "<prompt name or id>" --on openai:<model id> --on anthropic:<model id>
```

`replay` reads keys from `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and `GOOGLE_GENERATIVE_AI_API_KEY` only. A key that is set but cannot be used is named with the reason, for example "OPENAI_API_KEY is set, but Depth Chart cannot use it: it is shorter than 16 characters." It sends OpenAI and Anthropic requests to the providers' own addresses unless you pass `--openai-upstream` or `--anthropic-upstream`, and Google requests to Google's own address.

A run sends at most 200 requests unless you raise the cap (`--cap`, or the button in the dialog), to at most 5,000. The cap counts each request once; the retries above can add up to two more for each.

### Prices

Costs come from a small bundled table of Anthropic's first-party API prices, or from your own prices in `depthchart/prices.json`, in dollars per million tokens. The bundled prices come from [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing) and were last checked against it on 17 December 2026, the date each one shows. A price of your own looks like this:

```json
{
  "openai:<model id>": { "inputPerMTok": 1.25, "outputPerMTok": 10, "asOf": "2026-12-17" }
}
```

Claude Haiku 5.5 has two prices: a lower one for prompts up to 100,000 tokens and a higher one, for the whole request, over that. A prompt's length counts every input token, cache reads and writes included. The cost of an answer or a recorded call takes the price for the count the provider reported. The estimate takes the higher price for a call whose count is over 100,000 tokens, or is Depth Chart's own count (marked `~`) and 70,000 or more, since Anthropic's tokenizers can count about 30% apart; the most it can cost takes it when the count it prices (see [Limits](#limits)) is over 100,000. A price for it in `depthchart/prices.json` is one flat price, called lower than Depth Chart's unless it is at least the higher one.

Fast mode (`speed: "fast"`) has its own, higher prices on Claude Fable 5.2, Mythos 5.2, Opus 5.5 and Opus 5. A replay never asks for it: the same-format request drops `speed` and the `fast-mode` beta, and a converted one does not carry them, and the answer says so, so the estimate uses the standard prices. A call that ran in fast mode, as its usage says or, where the usage names no speed, as its request asked, costs the fast-mode prices; on any other model, or at a price from `depthchart/prices.json`, its cost is unknown. When the recorded calls ran in fast mode, a run's page and `depthchart replay` say that their times and costs, at fast-mode prices, do not compare like for like with a replay's (their times only, where the cost is unknown).

A replay of a call recorded here drops `fallbacks` and the `server-side-fallback` beta, and the answer says so: a fallback would run a refused request again on another model, at that model's prices. A kept case that asks for `fallbacks` is refused.

A model with no price shows "unknown". `depthchart/prices.json` sits in the folder meant to be committed, so a cloned repository can bring one: the estimate labels each price from it "not checked" when Depth Chart has no bundled price for that model, and "lower than Depth Chart's price" when it is below the bundled one. The file must be a plain file under 1 MB. A symbolic link is not read ("depthchart/prices.json was not read because it is a symbolic link (copy the file instead)"), and Depth Chart says so in the browser and in `status`, `groups`, `calls` and `replay`.

### What counts as the same

An answer is the same as the recorded one when its text reads the same, whitespace aside (case, punctuation and word order count), and it calls the same tools with the same arguments; tool calls with the same names in another order are the same. Otherwise it differs, or, when it is invalid JSON, has missing or extra keys, makes a different, missing or unexpected tool call, refuses, is cut off, is empty, or is much longer or much shorter, it is flagged instead.

## Command line

`depthchart --help` prints every command with its options; `depthchart <command> --help` prints one.

| Command | What it does |
|---|---|
| `depthchart [start]` | Records the calls your app sends through Depth Chart and shows them in your browser. |
| `depthchart run [options] -- <command...>` | Runs the command with both base URLs pointing at Depth Chart, records its calls, and exits with the command's exit code (128 + n when signal n stopped it, 127 when it was not found). Uses the Depth Chart already running for the folder, or starts one for as long as the command runs. |
| `depthchart status [--dir <path>] [--json]` | The version, whether Depth Chart is running for the folder and where, and what is stored there. Needs no running server. |
| `depthchart groups [--dir <path>] [--json]` | The prompts recorded: id, name, calls, kept, last seen and models. |
| `depthchart calls <prompt> [--dir <path>] [--json]` | The calls of one prompt, newest first, by the prompt's id or exact name. |
| `depthchart replay <prompt> --on <provider:model> [options]` | Replays the prompt's calls on one to three models, after printing the estimate and asking, then prints the depth chart. |
| `depthchart feedback [--bug \| --idea \| --model]` | Prints the address of a new GitHub issue and opens it in your browser, filled in with the Depth Chart version and, for a bug, your OS's name and release and your Node version; nothing else. It sends nothing itself; GitHub sees what the address holds when the form opens. See [Feedback and support](#feedback-and-support). |
| `depthchart --version` | Prints the version. |

Options:

| Option | Commands | Meaning |
|---|---|---|
| `--port <n>` | start, run | The port to listen on; 4664 by default. Without it, `run` takes any free port when 4664 is taken. |
| `--dir <path>` | all but feedback | The project folder, which must exist; the current folder by default. |
| `--openai-upstream <url>` | start, run, replay | Where OpenAI-format calls go, for example an OpenAI-compatible gateway. The provider's own address by default (for `run`, the app's own `OPENAI_BASE_URL` if it has one). |
| `--anthropic-upstream <url>` | start, run, replay | The same for Anthropic. |
| `--no-open` | start, feedback | Do not open the browser. |
| `--on <provider:model>` | replay | A model to replay on; the provider is `openai`, `anthropic` or `google`. Up to three. |
| `--limit <n>` | replay | Replay only the n newest calls that can be replayed. |
| `--cap <n>` | replay | The most requests the run may send: 200 by default, at most 5,000. |
| `--yes` | replay | Do not ask before sending. |
| `--json` | status, groups, calls, replay | Print JSON on stdout. |
| `--bug`, `--idea`, `--model` | feedback | Which form: a bug (the default), a feature, or a model or provider to support. |

A Depth Chart already running for a folder keeps its own settings: `run` uses it, and refuses a port flag, and an upstream flag or an `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` in the environment naming another address than the one it forwards to, since it cannot apply them to it.

`status`, `groups`, `calls` and `replay` say when `.depthchart/groups.json` is damaged or `depthchart/prices.json` was not read. `start` and `replay` stop cleanly when their terminal closes. For the version, use `--version`: `-v` is not an option.

Stopping: when `start` takes a moment to stop after Ctrl+C, it says "Saving recordings before stopping… (press Ctrl+C again to stop now)"; a second Ctrl+C stops it at once, and the recordings still being written may be lost. In `run`, Ctrl+C in the terminal reaches your command directly; if the command is still running 2 seconds later, `run` passes it a SIGINT of its own, so a command that takes longer than that to stop gets a second one. A SIGINT sent to `run` alone reaches the command 2 seconds later, if it is still running.

### One server per folder

One Depth Chart serves a folder at a time, and `.depthchart/server.lock` holds the claim. A second `depthchart start` there says `A Depth Chart server is already running for this folder at http://127.0.0.1:<port>.` and exits; `run` uses the one running. A `run` beside another `run`'s temporary server exits 2: start a shared server with `depthchart start`, then run both commands.

- **A server shutting down** keeps the folder until what it was writing is written: its health check says it is closing, and everything else gets 503 "Depth Chart is shutting down". Meanwhile `start` and `run` say "Waiting for the Depth Chart that is closing in this folder…", and take the folder once it is done.
- **A server starting** answers 503 "Depth Chart is still starting" to everything but its health check while it reads the folder.
- **A server that does not answer**, one that takes connections but says nothing within 3 seconds, is treated as not running. `run` can wait up to about 9 seconds for it before starting your command (it asks for up to 3 seconds, up to three times). A server paused with Ctrl+Z does not answer either, so after about 9 seconds another `start` or `run` can take its folder: resume it with `fg`, or stop it, first.
- **A lock left behind**, one that no Depth Chart server for the folder answers for, such as a crash leaves, is replaced, and the browser says so. While it is replaced, `.depthchart/server.lock.replacing` exists for a few milliseconds. If a start cannot replace it, it says why: "could not take .depthchart/server.lock: .depthchart/server.lock.replacing stayed taken by another start. If no other Depth Chart is starting in this folder, remove .depthchart/server.lock.replacing.", or that the lock "kept changing while this start tried to replace it, as when other starts in this folder are going on at once. Try again."

## What is stored, and where

| Path | What | In git? |
|---|---|---|
| `.depthchart/recordings/<date>/<id>.json` | One file per recorded call: the request body, the response, timing and token counts | No: `.depthchart/` ignores itself |
| `.depthchart/groups.json` | Prompt names you gave, and calls you merged or moved | No |
| `.depthchart/runs/<run id>/` | One folder per replay: `run.json`, and one file per answer | No |
| `.depthchart/server.json`, `.depthchart/server.lock` | The address of the Depth Chart running for the folder, and its claim on the folder, while it runs (and `server.lock.replacing`, for a few milliseconds while a stale lock is replaced) | No |
| `depthchart/cases/<id>.json` | Calls you chose to keep as test cases | Yes, this folder is meant to be committed |
| `depthchart/prices.json` | Your own prices, if you add them | Yes, if you like |

All of it is readable JSON. Nothing is stored anywhere else, and no key is stored at all.

Depth Chart reads only plain files here. A symbolic link, or anything that is not a regular file, is refused, and so is a file over its size limit: 1 MB for `prices.json`, `groups.json` and `server.json`, 25 MB for a recording, a kept case or a run's file. A refused file is skipped, with a notice in the browser saying which and why. A call whose recording would be over 25 MB, or whose answer is over 20 MB, is forwarded as usual but not recorded, and the browser says so.

## Safety

- **Local only.** Depth Chart listens on `127.0.0.1` and sends nothing except your app's calls to the provider you configured, and the replays you confirm. No account, no telemetry, no update check. `depthchart feedback` and the app's Feedback link send nothing themselves: they open GitHub's form in your browser, so GitHub sees what its address holds (the version and, from `depthchart feedback` for a bug, the OS and Node version).
- **Keys are never stored.** Your app's key passes through to the provider in the request header and is not written to disk or to a log. A replay key is read from the environment or held in memory for the session, and is sent only to the address configured for its provider, never to an address taken from a recording. Query-string values are stored as `REDACTED` (apart from `api-version` and `beta`), and so are the credential fields an app can put in a request body: key and token fields in any spelling, header bags, and tokens inside tool and MCP server definitions. In an MCP server's URL, the user info, the query, the fragment and long runs of letters and digits in the path are blanked; a URL that cannot be read keeps only its scheme.
- **A key quoted back is blanked too.** Before a recording is written, served or kept, any credential the app sent this session, any replay key, and any value blanked from the body is replaced with `REDACTED` wherever it appears, in an error or an answer, streamed or not. The call's notes say when that happened. Recordings an older build wrote are cleaned the same way when they are shown or kept.
- **Nothing is replayed without your confirmation** of an estimate for exactly those calls and models. A run is capped at 200 requests unless you raise the cap, to at most 5,000.
- **Recordings can contain user data.** Apart from those fields, a recording holds the request body and the response exactly as sent. If your app puts a secret elsewhere in the body, for example inside a message, it is stored. Recordings stay out of git unless you press "Keep as test case", which moves that one call to `depthchart/cases/` after a warning. Deleting a prompt's recordings also removes the prompt and the answers replayed for those calls, so no copy of their text is left behind; a run left with no answers is removed, and one that keeps only kept cases no prompt holds is renamed "Deleted prompt". It is refused while a replay of those calls is running ("A replay of these calls is still running. Stop it first, then delete."), and if a recording cannot be deleted it says how many were, with their replayed answers removed.
- **Recorded text is shown as text.** Prompts and answers are never rendered as HTML or followed as links.
- **Symbolic links are refused.** Depth Chart will not start, or keep a case, if `.depthchart` or `depthchart/cases` is a symbolic link, and it reads no file in `.depthchart/` or `depthchart/` that is one (see [What is stored](#what-is-stored-and-where)).
- **Web pages cannot reach it.** The browser UI's API needs a per-session token and refuses other origins, and its pages and answers carry `Cross-Origin-Resource-Policy: same-origin`; the proxy refuses requests that come from a browser.
- **A development tool.** Do not put it in front of production traffic.

## How grouping works

Depth Chart groups calls by the prompt they came from, so that a replay compares like with like. Unless you name the prompt (below), calls only share a group when they go to the same endpoint and offer the same tools. Then:

- **A system prompt of 20 words or more** identifies the prompt. Two calls belong together when their system prompts share at least 80% of their words, which allows for a name or a date filled in at run time, or when they share their first or their last 20 words, which allows for retrieved documents added at one end.
- **Without one,** the first user message decides. Two calls belong together when the messages are identical, share their lead (the instructions before the first colon or line break, such as `Summarize this ticket:`), or share their last line. A call that matches nothing waits in "Other calls (no shared prompt)", or in a group named after its short system prompt, until another call like it arrives.
- **A conversation is one prompt.** A chatbot's conversations, its later turns and a tool loop's rounds included, stay one prompt, by the system prompt or the catch-all, not one prompt per conversation; one that opens with the app's own greeting is no different. A conversation's later turns join the prompt its first message started. Few-shot calls group by their examples, and chats whose instructions are their first message stay one prompt. A long agent task or chat does not slow recording or start-up down.
- A prompt is named after the first six words of its system prompt, or of its first message. Rename it in the browser. A merge kept in `.depthchart/groups.json` holds: later calls never take merged calls out again, "Other calls" included, and an old link to a merged prompt opens the prompt that holds its calls, with its runs.

### Naming a prompt yourself

To name a prompt yourself, send the header `x-depthchart-prompt: <name>` with the request. Depth Chart removes it before forwarding, and every call with that name lands in one group, whatever its text. A name outside ASCII, sent as UTF-8, is read as UTF-8.

Do this when the rules above guess wrong for your app: for example when two different tasks share one long preamble, or when most of a system prompt changes on every call. When more than 200 different system prompts have been recorded for one endpoint and set of tools, the browser suggests it once.

## Limits

- **Grouping is a guess.** Two different tasks behind the same long preamble share their first 20 words, so they are merged; calls with no system prompt group only when their first messages share wording. Two system prompts right at the 80% line are, rarely, kept apart. An app with many prompts that share a large block of text (fixed instructions between per-user details) can see an occasional split prompt past about 100 such prompts, about 1 call in 300. Live grouping and a restart can disagree across catch-alls when a short system prompt carries a date. A folder grouped by 0.1.0 keeps a chatbot's one-prompt-per-conversation grouping after upgrading. Name such prompts with `x-depthchart-prompt`.
- **A system prompt that changes on every call** (retrieved documents in it, say) gives every call a group of its own. `.depthchart/groups.json` holds each prompt's text and is written again for every new one, so with thousands of them it grows large. Naming the prompt with `x-depthchart-prompt` keeps them in one.
- **Recorded:** OpenAI Chat Completions, OpenAI Responses and Anthropic Messages. Other endpoints are forwarded without being recorded. Google is a replay target only.
- **Replayed:** up to three models at a time, without streaming. Calls that depend on something the provider holds, or that cannot be costed before sending, are listed as not replayable and are never sent: calls that run in the background or continue an earlier response, provider-hosted tools, MCP servers, stored prompt templates, `item_reference` inputs, files given by `file_id`, Anthropic file sources and `container`, documents and files given by URL, and any part other than text, an image (PNG, JPEG, GIF, WebP, HEIC or HEIF; `image/jpg` is read as JPEG), a PDF, a text file or audio: Office files sent as files, and Anthropic `fallback` and `tool_reference` blocks, are refused. The reason names the part, for example "contains a part Depth Chart cannot cost before sending: image_url (application/pdf)". A kept case is also refused when it asks for a beta feature Depth Chart cannot cost (named in the reason), for `fallbacks`, or for Responses reasoning given only by its id, as the default multi-turn pattern with `store` on sends it.
- **Converting to another provider's format** carries what it can, and the answer notes what it could not, naming at most 20 things from the request and counting the rest ("and 12 more not named here"). Beta headers (`anthropic-beta`, `openai-beta`) and reasoning effort are not carried. A call that set no output limit is sent with none to OpenAI and Google, and with 16,000 tokens to Anthropic, which needs one; the answer says so. What the target's own library then changed, such as capping the output, is listed apart. Images in tool results are not carried to OpenAI models, and the estimate leaves them out there too.
- **Estimates of images and documents** are assumptions. An image counts as the most tokens its provider counts for one; the OpenAI and Google figures for this are not yet confirmed against the providers' documentation. An inline PDF counts 4,600 tokens a page for the pages it shows; in the worst case, a PDF that no provider's count vouches for counts at the most pages a provider accepts, 600 for most and 1,000 for Google, whatever it shows, and the estimate says how much of the worst case that is. An inline file that is neither a PDF nor text is not replayed. A call that uses Anthropic's compaction can have the provider run a summarisation, billed, that the estimate does not include.
- **Prices** are bundled only for Anthropic's models; add others in `depthchart/prices.json`. The cost of an answer or of a recorded call prices the prompt-cache tokens Anthropic reports at the model's own rates: a cache hit at its cache-hit price (0.025x to 0.1x the input rate, by model; the full input rate for a price from `depthchart/prices.json`), and a cache write at 1.25x the input rate for five minutes and 2x for an hour, or when the usage does not say which. Other providers' cached tokens are priced at the full input rate. The estimate cannot know how much of a prompt will be read from the cache, so it prices every input token at the full input rate. The worst case counts the input of a call recorded on another model at 1.35x the count reported for that model, adds each image and PDF page again at the most the target counts for one (images grow more than text between Claude models: at most about 1,600 tokens up to the 4.6 models, 4,784 on later ones) and, for a call from another provider that declares tools, 1,000 tokens for the target's instructions for them, and never counts it below Depth Chart's own count of the request; a call recorded on the model it is replayed on counts as reported, or by Depth Chart's own count if that is more. The 30% is Anthropic's figure for its own tokenizers (Claude 4.7 and later count about 30% more tokens for the same text than earlier models); Depth Chart applies 1.35x to any replay on another model, other providers' included, where no figure is published. The expected figure keeps the recorded count. The worst case allows for what an Anthropic request asks for: cache writes (2x the input rate for an hour's cache, 1.25x for five minutes) and US-only inference (1.1x, except on Claude Haiku 4.5, which rejects it); the expected figure uses the base rates. The cost of an answer or a recorded call adds US-only inference's 1.1x when its request set `inference_geo` to anything but `global` on a model that accepts it. The long-context beta (`context-1m`) adds nothing: Anthropic prices the whole 1M-token window of Claude 4.6 and later models at the standard rates, except Claude Haiku 5.5, which is priced by prompt length (see [Prices](#prices)). The demo's prices are made up.
- **A run is not stopped by closing its tab.** Cancel it on its page, or with Ctrl+C for `depthchart replay`.
- **Very large runs.** With the cap raised to thousands of requests, a run's page is heavy while the run goes on.
- **One server per folder, with narrow gaps.** A server stuck closing makes `start` and `run` wait about 50 seconds and then refuse. A process on this machine that knows the folder's path can pose as its server, so on a shared machine trust only your own. Two very narrow races can still give a folder two servers: a guard a crash left behind meeting three starts within milliseconds, or a start frozen for over 5 seconds inside its final rename.
- **Start-up** reads at most 32 MB of recordings at a time, however many there are.
- **This machine only.** Depth Chart answers as `127.0.0.1` or `localhost`, so an app in a container cannot reach it yet. `HTTP_PROXY` and `HTTPS_PROXY` are ignored.
- **`run` on Windows** cannot start a `.cmd` shim such as `npm` or `pnpm`; name the program itself, for example `depthchart run -- node server.js`.
- **The sample app with real keys.** `examples/support-bot` uses a real key only when `DEPTHCHART_DEMO_OPENAI_MODEL` or `DEPTHCHART_DEMO_ANTHROPIC_MODEL` names a model; without them it stays fake and never reads your keys. Real mode makes real calls, billed to your key, and needs Depth Chart started with `pnpm demo:real`, which forwards to the real providers. Through `pnpm demo:fake` your key would reach only the fake provider, so the sample app checks first and refuses.

## Development

```sh
pnpm test          # unit and integration tests; uses the fake provider, needs no key
pnpm typecheck
pnpm test:build    # builds, then checks the built UI and server
pnpm site:check    # builds the landing page's image and checks what it serves; needs Docker
```

What changed in each version is in [CHANGELOG.md](CHANGELOG.md), and the look is in [docs/brand.md](docs/brand.md). The landing page is in `site/`; [site/README.md](site/README.md) says how it is built and served. [CONTRIBUTING.md](CONTRIBUTING.md) has the rules for a change.

## Feedback and support

- **A bug, an idea, or a model to support:** open an issue with one of [the forms](https://github.com/JayGadhia1/depthchart/issues/new/choose), or run `depthchart feedback` (`--idea` for a feature, `--model` for a model or provider). It prints the address of the bug form, or the one you chose, and opens it in your browser, filled in with the Depth Chart version and, for a bug, your OS's name and release and your Node version. Nothing else goes in it. The command sends nothing itself. It opens GitHub's form in your browser, so GitHub sees what the address holds (the version and, for a bug, the OS and Node version); nothing is posted until you submit it. `--no-open` prints the address only. The Feedback link at the right of the app's status bar opens the bug form with the version, which GitHub likewise sees.
- **A question:** ask in [Discussions](https://github.com/JayGadhia1/depthchart/discussions/categories/q-a).
- **A security problem:** report it privately, as [SECURITY.md](SECURITY.md) says, never in a public issue. For anything else that should not be public, email jay@depthchart.dev.

Never paste an API key into an issue or a discussion, and paste only prompts or recordings you are free to share. Depth Chart never needs your key to debug.

A paid add-on for teams is planned; say what you would want from it: https://github.com/JayGadhia1/depthchart/discussions/1

## Licence

MIT. The browser UI bundles React and the Inter and JetBrains Mono fonts; their licences are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
