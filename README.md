<img src="ui/public/favicon.svg" alt="" width="48" height="48">

# Depth Chart

Depth Chart is a free, local tool for developers whose apps call language models. It records the model calls your app really makes, then replays them on other models, so you can see what switching would change (the answers, the cost, the time) before you switch.

It sits between your app and the provider, saves every call as a plain file in your project, groups the calls by the prompt they came from, and shows them in a browser tab. For each prompt it keeps a depth chart: the model your app uses today (the starter) and every model you tried in its place, closest answers first.

![Depth Chart replaying one prompt's recorded calls on other models: the list of prompts, the models ranked against the one the app uses, the cost estimate shown before anything is sent, and the answers side by side with changed words marked. Recorded with the demo's fake models and made-up prices.](docs/media/demo.gif)

<sub>The demo, on a fake provider with made-up prices. Nothing is billed.</sub>

Website: https://depthchart.dev

[![CI](https://github.com/JayGadhia1/depthchart/actions/workflows/ci.yml/badge.svg)](https://github.com/JayGadhia1/depthchart/actions/workflows/ci.yml)

## Quick start

1. **Install it** (Node 22 or later): `npm i -g depthchart-cli`. See [Install](#install).
2. **Record.** In your project's folder, start your app through Depth Chart, with the command you use to start it:

   ```sh
   depthchart run -- npm start
   ```

   Use your app as usual. Its model calls go on to the provider as before, with your own key, and Depth Chart keeps a copy of each. Your app's library must read `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`, as the official SDKs do: see [What each library needs](#what-each-library-needs).
3. **Open the app.** `run` prints its address (`UI: http://127.0.0.1:4664`); open it while your command runs. Later, `depthchart` in the same folder opens it again. Each prompt your app sent is listed with its calls.
4. **Replay a prompt.** Open a prompt, press Replay, choose up to three models, and press Estimate. Read the estimate (requests, tokens, cost, the most it can cost), then press Run. A replay sends real requests, billed to your own key for each provider: set `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `GOOGLE_GENERATIVE_AI_API_KEY` before starting Depth Chart, or paste the key into the dialog.
5. **Read the result.** The run's page shows your calls down and the models across, each answer marked the same, differs, flagged or failed, with the cost per 1,000 calls and the median time beside the starter's. Select a cell to see the two answers side by side with the changed words marked. The prompt's Models tab ranks every model tried on it, closest answers first.

No key yet? [Try the demo](#try-the-demo): a fake provider, nothing billed.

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

The package is `depthchart-cli`; the command it installs is `depthchart`. `npm i -g` is short for `npm install --global`. To use Depth Chart without installing it, write `npx depthchart-cli` where this README says `depthchart`:

```sh
npx depthchart-cli --help
```

## Try the demo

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

`pnpm demo:replay` takes the prompt that extracts invoice fields as JSON and replays its three calls on `fake-terse` and `fake-json-broken`. It first prints the estimate and where the requests will go, and asks before it sends anything. Answer `y`, and it ends with the depth chart:

```
MODEL                    COST / 1K CALLS  MEDIAN TIME  SAME  DIFFERS  FLAGGED  FAILED
fake-small (recorded)              $0.20       403 ms     -        -        -       -
openai:fake-terse                  $0.10       258 ms     3        0        0       0
openai:fake-json-broken            $0.05       353 ms     0        0        3       0
```

`fake-terse` cuts each answer to its first six words; these JSON answers are short enough to come through whole, so all three are the same. `fake-json-broken` drops the last character of every answer that was asked to be JSON, so all three are flagged as invalid JSON.

The demo uses made-up prices for its fake models (`examples/support-bot/depthchart/prices.json`), so its estimates and tables show costs. They are not the price of any real model, and since Depth Chart has no price of its own to check them against, the estimate says "not checked" beside each. `pnpm demo:fake` also prints the same replay as a command for the built CLI, ready to copy.

The fake provider answers like OpenAI, Anthropic and Google, and changes its answer by the model's name; a name can carry several, as in `fake-terse-slow`. In the demo each model also takes a fixed time to answer, so their speeds compare as real models' would.

| Model | What it does | Time to answer in the demo |
|---|---|---|
| `fake-small` | The normal answer, the one the sample app records | 400 ms |
| `fake-terse` | Keeps the first six words of the answer | 250 ms |
| `fake-wordy` | Gives the answer three times | 900 ms |
| `fake-json-broken` | Drops the last character of an answer that was asked to be JSON | 350 ms |
| `fake-other-tool` | Calls a tool named `other_tool` instead of the one it was offered | 450 ms |
| `fake-slow` | Waits 300 ms longer before answering | 300 ms more |
| `fake-flaky` | Answers every third request to it with a 500 error. A replay tries a failed request again, so these come back as answers, not failures | 400 ms |

Try others with `pnpm demo:replay "<prompt name>" --on <provider:model> --on …`, for example `pnpm demo:replay "You help customers of Acme Outdoor Gear with questions…" --on anthropic:fake-other-tool`. The prompt names are in the browser and in `node dist/cli.js groups --dir examples/support-bot`.

The demo reaches only the fake provider, on `127.0.0.1:4663`. `pnpm demo:fake` gives Depth Chart a made-up key for OpenAI, Anthropic and Google and points all three at the fake; `pnpm demo:replay` does the same. Neither reads a key or an address from your shell, and neither accepts a flag that could point it elsewhere. If port 4663 is taken, set `DEPTHCHART_FAKE_PORT` to another port for both. The sample app uses a real key only when `DEPTHCHART_DEMO_OPENAI_MODEL` or `DEPTHCHART_DEMO_ANTHROPIC_MODEL` names a model; real mode makes real calls, billed to your key, and needs Depth Chart started with `pnpm demo:real`, which forwards to the real providers. Through `pnpm demo:fake` your key would reach only the fake provider, so the sample app checks first and refuses.

## Recording

`depthchart run -- <command>` starts Depth Chart, runs your command with the base URL variables pointing at it (the four in [the table](#what-each-library-needs)), and stops when your command does. Calls go on to wherever they would have gone without Depth Chart: the address your app's own variable named, or the provider's. If both of a provider's variables name different addresses (`OPENAI_BASE_URL` and `OPENAI_API_BASE`, or `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_URL`), `run` stops and names both: unset one, or pass the upstream flag. Your API key stays in your app and passes through.

When the command ends, `run` says how many calls it recorded ("19 calls recorded."), or "No calls recorded: check that your app uses OPENAI_BASE_URL or ANTHROPIC_BASE_URL.", then how to name a prompt yourself, and exits with the command's own exit code.

Or keep Depth Chart running on its own and point your app at it:

```sh
depthchart                # in your project's folder; opens the browser
```

Your app gets exactly the response the provider sent, streaming included, and if recording a call fails, the call itself still succeeds. Recorded: OpenAI Chat Completions, OpenAI Responses and Anthropic Messages. Other endpoints are forwarded without being recorded. Google is a replay target only.

While it runs, `depthchart` and `depthchart run` print one line, starting "Depth Chart:", for each kind of problem (an upstream it cannot reach, a stream that broke, a folder it cannot write, a request to a path it does not forward, `.depthchart` deleted), at most once a minute. A request from a web page (one carrying Origin or a browser's Sec-Fetch headers) to a path Depth Chart does not forward gets 403, and no line in the terminal. If `.depthchart` is deleted while Depth Chart runs, it makes the folder again, with its lock and `server.json`; the calls deleted with it are gone. A start that cannot write its folder says so and suggests `--dir`, and starting in your home folder or at `/` prints a warning, since every app pointed there lands in one `.depthchart`.

### In the browser

- **All prompts** lists every prompt: the model it uses (the starter), the closest other model tried on it with how many answers were the same, its calls, its kept test cases, and when it was last called.
- **A prompt** has three tabs. **Models** is the depth chart: the starter, then each model tried, closest answers first, with how many answers were the same, differ or are flagged, Words changed (the median share of words removed or added in the answers that differ), the cost per 1,000 calls and the median time, each beside the starter's. On a prompt nothing has been replayed on yet, it proposes the cheapest priced model from the starter's provider as a next step. **Calls** lists the recorded calls; select one to see its request, its answer and its details, and to keep it as a test case. **Runs** lists the replays of this prompt. Click the prompt's name in the top bar to rename it.
- **The Compare menu** at the right of a prompt's tab row sets what its answers are compared on: the whole answer, the first line (for a label or a yes/no followed by a reason), JSON fields, or tool calls. Changing it sends nothing; the verdicts are worked out again from what is stored.
- **A run** shows calls down and models across. Select a cell to see the recorded answer and the replayed one side by side, with the changed words marked, and under the replayed one what could not be carried over to that model, what Depth Chart set itself (such as an output limit Anthropic needs), and what the target's library changed. While a run goes, its page and the list of runs count the answers, the failures and the requests sent, also for a replay started from the command line. In the grid's summary, First error gives each model's first failure, and After it says when nothing more was sent to a model whose provider refused the key.
- **Status** shows what Depth Chart has seen since it started: where calls go, how many failed, and the last error with when it happened; where each key comes from (never the key); what is stored, with the calls the folder came with and a Trust them button (see [Kept cases and trust](#kept-cases-and-trust)); whether the recording key is for this session only; and recent notices.

The bar along the bottom shows whether Depth Chart is recording (click it to pause), its address, the calls recorded, the size on disk, where calls are sent and the version.

## How grouping works

Depth Chart groups calls by the prompt they came from, so that a replay compares like with like. Unless you name the prompt (below), calls only share a group when they go to the same endpoint and offer the same tools. Then:

- **A system prompt of 20 words or more** identifies the prompt. Two calls belong together when their system prompts share at least 80% of their words, which allows for a name or a date filled in at run time, or when they share their first or their last 20 words, which allows for retrieved documents added at one end.
- **A shorter system prompt of 10 words or more**, not counting numbers, also says which prompt its calls belong to when it is sent the same way, numbers in it aside (such as 50, 4.5, 2026-12-17 or 10:30; a word with a digit in it, such as B2B or v2, still counts): they are one prompt, unless two different first messages share a template (a lead such as `Summarize this ticket:`, or a last line), which makes a prompt of its own. The same message sent twice, or the same earlier turns, does not.
- **Under a shorter, generic system prompt** (such as "You are a helpful assistant."), **or none,** the first user message decides. Two calls belong together when the messages are identical, share their lead (the instructions before the first colon or line break), or share their last line. A call that matches nothing waits in "Other calls (no shared prompt)", or in a group named after its short system prompt, until another call like it arrives.
- **A conversation is one prompt.** A chatbot's conversations, its later turns and a tool loop's rounds included, stay one prompt, by the system prompt or the catch-all; one that opens with the app's own greeting is no different. Few-shot calls group by their examples.
- **One preamble, several tasks.** An app that sends the same system prompt with several tasks, such as an agent's or a framework's preamble, gets one prompt for all of them, unless their first messages share a template. The browser can only move calls into a prompt that exists, not split one into new prompts; to keep such tasks apart, send `x-depthchart-prompt` with each call.
- **Names.** A prompt is named after the first sentence of its system prompt, or of its first message, running on into the next while it is under 30 characters; a name longer than 60 characters is cut after a whole word and ends with "…". Code blocks, headings and tags that only mark the structure (a line of tags, `<role>…</role>`) are passed over; a placeholder such as `<company>` is kept. Prompts named by an earlier version keep their names. Rename a prompt in the browser. A merge kept in `.depthchart/groups.json` holds: later calls never take merged calls out again, and an old link to a merged prompt opens the prompt that holds its calls, with its runs.
- **After an upgrade** that groups calls differently, a prompt an older version saved keeps its id, name, merges and kept cases where its calls still belong together; a replay run whose prompt no longer exists is shown with the prompt that holds its calls now, and one whose calls are now in several prompts is named in a notice, once.

### Naming a prompt yourself

To name a prompt yourself, send the header `x-depthchart-prompt: <name>` with its calls. Depth Chart removes it before forwarding, and every call with that name lands in one group, whatever its text. A name outside ASCII, sent as UTF-8, is read as UTF-8. Do this when the rules above guess wrong for your app: for example when two different tasks share one long preamble, or when most of a system prompt changes on every call. When more than 200 different system prompts have been recorded for one endpoint and set of tools, the browser suggests it once.

## Replay and the estimate

**A replay sends real requests, billed to your own provider accounts.** Depth Chart shows the estimate first and sends nothing until you confirm it, and a run sends exactly the calls the estimate counted: a call that changed since is not sent.

In the browser, open a prompt and press Replay. Choose up to three models; the model field suggests the models with a price, cheapest first, with what this prompt's calls would cost on each, and you can still type any id. Enter in a model field asks for the estimate (it never starts a run). "Also replay on … the starter, as a baseline", ticked by default, replays the calls on the starter itself, to show how much its own answers vary from call to call; it is shown as "again" and does not count toward the three models. A key comes from the environment Depth Chart was started in, or you paste it into the dialog, where it is held in memory for this session only. A run started in the browser keeps going if you close the tab; Cancel on its page stops it. Requests already on their way when you cancel are sent and may be billed, but their answers are not kept; the run's page says how many.

From the command line, with the key in the environment:

```sh
export OPENAI_API_KEY=...
depthchart replay "<prompt name or id>" --on openai:<model id> --on anthropic:<model id>
```

`replay` reads keys from `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and `GOOGLE_GENERATIVE_AI_API_KEY` only, and checks them before anything else. A key that is set but cannot be used is named with the reason. It sends OpenAI and Anthropic requests to the providers' own addresses unless you pass `--openai-upstream` or `--anthropic-upstream`, and Google requests to Google's own address unless you pass `--google-upstream <url>` (an address ending in `/v1beta`). It prints the estimate, asks, replays in its own process and prints the depth chart; under it, what each model was not given as recorded and, for a model whose answers failed, its first error. It exits 1 when every answer failed, or when there was nobody to answer its question; in scripts, pass `--yes`.

### What the estimate says

- how many requests each model gets, its tokens, and its cost where a price is known (counts Depth Chart estimated itself are marked `~`);
- where each provider's requests will go;
- the most it could cost if every answer ran to its output limit, or that a call sets no limit, so nothing bounds the cost short of the model's own maximum;
- under "How this is estimated", folded: where the prices came from, each model's own worst case, the most requests with retries, and the counts it had to assume.

When no provider's count vouches for a call's tokens (a kept case, a call not recorded here, or a recording made here with no counts of its own), the worst case counts each byte of the request's text as a token, with allowances for its images and tools, and each PDF at the most pages a provider accepts (600, or 1,000 for Google). A PDF whose pages Depth Chart cannot count (none shows, or they sit in a stream it cannot read) is counted, in the most it can cost, at the most pages the target's provider takes. The worst case also prices what an Anthropic request asks for above the base rate: a cache write (2x the input rate for an hour, 1.25x for five minutes), US-only inference (1.1x on Claude 4.6 and later models; Claude Haiku 4.5 rejects it), and 1,000 tokens for each reasoning item stored with the provider; and Claude Haiku 5.5's higher prices for a prompt that may be over 100,000 tokens.

### Retries and the cap

`--cap <n>` (or the button in the dialog) is the most requests a run may send, retries included: 200 by default, at most 5,000. A request answered with a 429, 500, 502, 503 or 529, or whose connection fails before any of it is written, is tried up to twice more, but only while the cap leaves room after every call has been sent once. A request whose connection fails after any of it was written is never sent again, and Node's HTTP client is not allowed to send a request again by itself. A replay answer larger than 25 MB is not read: that answer fails, and it is not sent again.

If a model's provider says the key, the account or the region cannot be used (any 401, for one), Depth Chart sends it nothing more for the rest of the run and shows its first error; one call refused for its content stops nothing.

### What can be replayed

A call goes out in its own API format when the provider matches, always to the provider's standard endpoint (`/chat/completions`, `/responses` or `/v1/messages`) with the model you chose, even for a call recorded on an Azure-style `/deployments/<name>/…` path. It is converted to OpenAI, Anthropic or Google's format when the provider differs. Converting carries what it can, and the answer notes what it could not; a JSON schema for structured output and inline PDFs are carried to models of another provider.

- **Conversations kept at the provider.** A Responses call that continues an earlier one (`previous_response_id`, or `item_reference` as the Vercel AI SDK sends by default) is replayed when the earlier calls were recorded in the same folder: Depth Chart writes the whole conversation into the request, without the reasoning the provider keeps. When an earlier call is not in the folder, the call is not replayed. When you keep a turn of a conversation as a test case, later turns still replay: Depth Chart remembers what this machine kept, in `.depthchart/kept.json`. A kept case that a repository brought, or one edited since, and a call not recorded here, are never used as an earlier turn of a call recorded here.
- **Not replayed**, listed with the reason and never sent: calls that run in the background, provider-hosted tools, MCP servers, stored prompt templates, files given by `file_id`, Anthropic file sources and `container`, documents and files given by URL, and any part Depth Chart cannot cost before sending (anything but text, an image, a PDF, a text file or audio). OpenAI calls that ask for audio output, web search or predicted outputs, and chat calls that refer to an earlier audio answer by its id, are not replayed, because Depth Chart cannot price them. Replays on OpenAI search models, which bill each search on top of tokens, are refused unless `depthchart/prices.json` prices the model with a `"note"`; a call recorded on a search model replays on other models as any call.

### Prices

Costs come from a small bundled table of Anthropic's first-party API prices, or from your own prices in `depthchart/prices.json`, in dollars per million tokens. The bundled prices come from [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing) and were last checked against it on 17 December 2026, the date each one shows. A price of your own looks like this; an entry may add a `"note"` of up to 500 characters saying what the price includes:

```json
{
  "openai:<model id>": { "inputPerMTok": 1.25, "outputPerMTok": 10, "asOf": "2026-12-17" },
  "openai:gpt-4o-search-preview": { "inputPerMTok": 2.5, "outputPerMTok": 10, "asOf": "2026-12-01", "note": "Includes $25 per 1,000 searches" }
}
```

A model with no price shows "unknown". `depthchart/prices.json` sits in the folder meant to be committed, so a cloned repository can bring one: the estimate labels each price from it "not checked" when Depth Chart has no bundled price for that model, and "lower than Depth Chart's price" when it is below the bundled one. The file must be a plain file under 1 MB; a symbolic link is not read, and Depth Chart says so.

Claude Haiku 5.5 has two prices: a lower one for prompts up to 100,000 tokens and a higher one, for the whole request, over that. The estimate takes the higher price for a call whose count is over 100,000 tokens, or is Depth Chart's own count (marked `~`) and 70,000 or more, since Anthropic's tokenizers can count about 30% apart. Fast mode (`speed: "fast"`) has its own, higher prices on Claude Fable 5.2, Mythos 5.2, Opus 5.5 and Opus 5; a replay never asks for it, and when the recorded calls ran in fast mode, a run's page and `depthchart replay` say their times and costs do not compare like for like. A replay of a call recorded here drops `fallbacks` and the `server-side-fallback` beta, and the answer says so.

### What counts as the same

An answer is the same as the recorded one when its text reads the same, whitespace aside (case, punctuation and word order count), and it calls the same tools with the same arguments, in any order. Otherwise it differs, or, when it is invalid JSON, has missing or extra keys, makes a different, missing or unexpected tool call, refuses, is cut off, is empty, or is much longer or much shorter, it is flagged instead. The Compare menu can compare on the first line, JSON fields or tool calls instead (see [In the browser](#in-the-browser)).

## Kept cases and trust

**Keep as test case** moves one call to `depthchart/cases/`, a folder meant to be committed, after asking in the app's own dialog. Its group's name goes with it, so a fresh clone shows the case in the group its saved name says. A kept case is a file anyone could have written, so the estimate never believes its token counts.

Every call Depth Chart records is sealed with a key kept in your own config folder (`~/.config/depthchart`, or `$XDG_CONFIG_HOME/depthchart`; `%APPDATA%\depthchart` on Windows), never in the project. A recording in `.depthchart/recordings` without this machine's seal, such as one a cloned repository committed, counts as not recorded here: its prompt is marked "not recorded here" (in the app, under its own heading in the sidebar), and it is costed as a kept case is, never grouped with your own calls or kept as a test case, and left out of replays unless you pass `--include-repository` or tick "Include the calls that came with the folder" in the replay dialog. The app, the terminal and `depthchart status` say how many there are.

**Upgrading from 0.2:** recordings made by 0.2 have no seal. If this machine recorded them, stop Depth Chart and run `depthchart trust` in the folder, or press Trust them on the app's Status page: either says how many it will seal and asks first. Your prompts, the names you gave them and their runs are kept meanwhile, and come back when you do.

```sh
depthchart trust
```

```
19 recordings in .depthchart/recordings are not sealed as this machine’s own.
Trusting them seals them as recorded here: the estimate then believes their token counts, and replays include them. Do this only if this machine recorded them (with Depth Chart 0.2 or earlier), never for recordings that came with a repository or an archive.
Seal them as recorded on this machine? [y/N] y
Sealed 19 recordings as recorded on this machine.
```

`trust` refuses when git tracks the recordings (they came with the repository), when `.depthchart` holds a git repository of its own (a submodule, or one planted there), when the recordings are under a name Depth Chart never writes (another case, or letters a file system folds, such as `.DepthChart/Recordings` or `recordingſ`), or when git cannot say. Never trust recordings that came with a repository or an archive.

Depth Chart will not use a config folder inside the project folder (`XDG_CONFIG_HOME` pointed into it), where a repository could put a key of its own: it uses a key for this session only, and says so. Started in your home folder, it uses your own key, unless git tracks the key file there. While a key is for this session only, `depthchart status` says so and `depthchart trust` will not seal anything.

## Windows

- **`run` on Windows** looks for your command as Command Prompt does, with `PATHEXT`, but Depth Chart's own lookup never uses the current folder, where a cloned repository could have put an `npm.cmd` or a `node.exe`: for a program in the current folder, write `.\name`. A `.cmd` shim that falls back to a bare `node` (a `pnpm.cmd` or `yarn.cmd` installed with `npm install -g`, or one in `node_modules\.bin` with no `node.exe` beside it) has `cmd.exe` look `node` up itself, and `cmd.exe` looks in the current folder first, as it does without Depth Chart.
- `run` starts `.exe`, `.com`, `.cmd` and `.bat` programs, the Microsoft Store's `python.exe` included; for a `.ps1` or `.js`, name the program that runs it first, for example `depthchart run -- node server.js`. For a `.cmd` or `.bat` program, `run` refuses an argument with a line break, a command line longer than `cmd.exe` takes (8,191 characters), and a network folder such as `\\wsl.localhost\…`, where `cmd.exe` cannot work: map it to a drive letter, or run the program's own `.exe` or `node` directly. A `.cmd` or `.bat` that turns on delayed expansion itself can still read `!NAME!` in an argument; npm's, pnpm's and yarn's do not.
- npm's own `.cmd` shims cannot run from a folder whose path contains `&` or `^`, with or without Depth Chart.
- **Ctrl+C.** The console gives Ctrl+C and Ctrl+Break to every program in the window, your command included, so `run` passes neither on: it waits for your command to stop, keeps recording until it does, and exits with the command's own exit code. A `.cmd` program such as `npm` may first ask "Terminate batch job (Y/N)?", as it does without Depth Chart. If your command is still running at a second Ctrl+C or Ctrl+Break, `run` ends it, says so, keeps what it recorded, and exits 130; for a `.cmd` such as `npm`, that ends `cmd.exe`, and the programs it started have had the second Ctrl+C from the console too. Closing the window reaches your command as well, and Windows ends every program in it a few seconds later; `run` saves what it recorded if your command stops within that time.
- Windows never sends `run` a SIGTERM: ending `run` with `taskkill /F` or Task Manager stops it at once, losing a call still in progress, and Windows then ends the program `run` started but not the programs that one started (with `npm start`, your server keeps running); `taskkill /F /T` ends them all.

## Command line

`depthchart --help` prints every command with its options; `depthchart <command> --help` prints one.

| Command | What it does |
|---|---|
| `depthchart [start]` | Records the calls your app sends through Depth Chart and shows them in your browser. |
| `depthchart run [options] -- <command...>` | Runs the command with the base URL variables pointing at Depth Chart, records its calls, and exits with the command's exit code (128 + n when signal n stopped it, 127 when it was not found; on Windows, 130 when a second Ctrl+C ended it). Uses the Depth Chart already running for the folder, or starts one for as long as the command runs. |
| `depthchart status [--dir <path>] [--json]` | The version, whether Depth Chart is running for the folder and where, and what is stored there, with how many calls were not recorded here. Needs no running server. |
| `depthchart groups [--dir <path>] [--json]` | The prompts recorded: id, name, calls, kept, last seen and models. |
| `depthchart calls <prompt> [--dir <path>] [--json]` | The calls of one prompt, newest first. Give the prompt's id, its name ("..." will do for "…", and so will the name without its final "…"), or the first 12 characters or more of its name. |
| `depthchart replay <prompt> --on <provider:model> [options]` | Replays the prompt's calls on one to three models, after printing the estimate and asking, then prints the depth chart. `replay --help` lists its exit codes. |
| `depthchart trust [--dir <path>] [--yes]` | Seals the folder's recordings an earlier version made on this machine, after saying how many and asking. See [Kept cases and trust](#kept-cases-and-trust). |
| `depthchart feedback [--bug \| --idea \| --model]` | Prints the address of a new GitHub issue and opens it in your browser, filled in with the Depth Chart version and, for a bug, your OS's name and release and your Node version; nothing else. It sends nothing itself; GitHub sees what the address holds when the form opens. See [Feedback and support](#feedback-and-support). |
| `depthchart --version` | Prints the version. |

`calls` and `replay` take a prompt by its id, its name or the start of its name (at least 12 characters); when several names fit what you typed, they are listed. With `--yes`, `replay` takes only the exact id or name.

Options:

| Option | Commands | Meaning |
|---|---|---|
| `--port <n>` | start, run | The port to listen on; 4664 by default. Without it, `run` takes any free port when 4664 is taken. |
| `--dir <path>` | all but feedback | The project folder, which must exist; the current folder by default. |
| `--openai-upstream <url>` | start, run, replay | Where OpenAI-format calls go, for example an OpenAI-compatible gateway. The provider's own address by default (for `run`, the app's own `OPENAI_BASE_URL` if it has one). |
| `--anthropic-upstream <url>` | start, run, replay | The same for Anthropic. An address ending in `/v1` is taken as the API's root. |
| `--google-upstream <url>` | start, run, replay | Where replays on Google go, an address ending in `/v1beta`; Google's own by default. |
| `--no-open` | start, feedback | Do not open the browser. |
| `--on <provider:model>` | replay | A model to replay on; the provider is `openai`, `anthropic` or `google`. Up to three. |
| `--limit <n>` | replay | Replay only the n newest calls that can be replayed. |
| `--cap <n>` | replay | The most requests the run may send, retries included: 200 by default, at most 5,000. |
| `--include-repository` | replay | Also replay calls the folder came with, which were not recorded on this machine. |
| `--yes` | replay, trust | Do not ask first. For `replay`, the prompt must then be its exact id or name. |
| `--json` | status, groups, calls, replay | Print JSON on stdout. |
| `--bug`, `--idea`, `--model` | feedback | Which form: a bug (the default), a feature, or a model or provider to support. |

An upstream given as plain `http` to another machine is warned about, since your key would cross the network unencrypted. A Depth Chart already running for a folder keeps its own settings: `run` uses it, and refuses a port flag, and an upstream flag or a base URL variable naming another address than the one it forwards to, since it cannot apply them to it.

`status`, `groups`, `calls` and `replay` say when `.depthchart/groups.json` is damaged or `depthchart/prices.json` was not read. `start` and `replay` stop cleanly when their terminal closes. For the version, use `--version`: `-v` is not an option.

Stopping: when `start` takes a moment to stop after Ctrl+C, it says "Saving recordings before stopping… (press Ctrl+C again to stop now)"; a second Ctrl+C stops it at once, and the recordings still being written may be lost. In `run`, Ctrl+C in the terminal reaches your command directly; if the command is still running 2 seconds later, `run` passes it a SIGINT of its own. A SIGINT sent to `run` alone reaches the command 2 seconds later, if it is still running. On Windows, see [Windows](#windows).

### One server per folder

One Depth Chart serves a folder at a time, and `.depthchart/server.lock` holds the claim. A second `depthchart start` there says `A Depth Chart server is already running for this folder at http://127.0.0.1:<port>.` and exits; `run` uses the one running. A `run` beside another `run`'s temporary server exits 2: start a shared server with `depthchart start`, then run both commands.

- **A server shutting down** keeps the folder until what it was writing is written; meanwhile `start` and `run` say "Waiting for the Depth Chart that is closing in this folder…", and take the folder once it is done.
- **A server starting** answers 503 "Depth Chart is still starting" to everything but its health check while it reads the folder.
- **A server that does not answer** within 3 seconds is treated as not running; `run` can wait up to about 9 seconds for it. A server paused with Ctrl+Z does not answer either, so resume it with `fg`, or stop it, first.
- **A lock left behind**, such as a crash leaves, is replaced, and the browser says so. If a start cannot replace it, it says why and what to remove.

## What is stored, and where

| Path | What | In git? |
|---|---|---|
| `.depthchart/recordings/<date>/<id>.json` | One file per recorded call: the request body, the response, timing, token counts and this machine's seal | No: `.depthchart/` ignores itself |
| `.depthchart/groups.json` | Prompt names you gave, calls you merged or moved, and what each prompt is compared on | No |
| `.depthchart/kept.json` | The cases this machine kept, each sealed, so that a later turn of their conversation can still be replayed | No |
| `.depthchart/runs/<run id>/` | One folder per replay: `run.json`, and one file per answer | No |
| `.depthchart/server.json`, `.depthchart/server.lock` | The address of the Depth Chart running for the folder, and its claim on the folder, while it runs | No |
| `depthchart/cases/<id>.json` | Calls you chose to keep as test cases | Yes, this folder is meant to be committed |
| `depthchart/prices.json` | Your own prices, if you add them | Yes, if you like |
| `recording-key.json` in your config folder | The key that seals your recordings, readable only by you | Outside every project |

All of it is readable JSON, and no API key is stored at all. Depth Chart reads only plain files here. A symbolic link, or anything that is not a regular file, is refused, and so is a file over its size limit: 1 MB for `prices.json`, `groups.json` and `server.json`, 25 MB for a recording, a kept case or a run's file. A refused file is skipped, with a notice in the browser saying which and why. A call whose recording would be over 25 MB, or whose answer is over 20 MB, is forwarded as usual but not recorded, and the browser says so.

## Known limits

- **Grouping is a guess.** Two different tasks behind the same long preamble share their first 20 words, so they are merged; calls with no system prompt group only when their first messages share wording. Two system prompts right at the 80% line are, rarely, kept apart. An app with many prompts that share a large block of text can see an occasional split prompt past about 100 such prompts, about 1 call in 300. Live grouping and a restart can disagree across catch-alls when a short system prompt carries a date. Under a generic system prompt of fewer than 10 words, two calls with the same first message still make a prompt of their own (an app that sends "Continue the story 1" twice, say). Two short system prompts that differ only in a number ("on a scale of 1 to 5", "on a scale of 1 to 100") are one prompt; two that differ in a word with a digit in it ("B2B", "B2C") are not. Name such prompts with `x-depthchart-prompt`.
- **A system prompt that changes on every call** (retrieved documents in it, say) gives every call a group of its own, and `.depthchart/groups.json` grows with them. Naming the prompt with `x-depthchart-prompt` keeps them in one.
- **Replayed** up to three models at a time (plus the starter again), without streaming. Beta headers (`anthropic-beta`, `openai-beta`) and reasoning effort are not carried to another provider. A call that set no output limit is sent with none to OpenAI and Google, and with 16,000 tokens to Anthropic, which needs one. Images in tool results are not carried to OpenAI models. How real Gemini treats JSON schema keywords its library drops is not checked.
- **Estimates of images and documents** are assumptions. An image counts as the most tokens its provider counts for one; the OpenAI and Google figures are not yet confirmed against the providers' documentation. An inline PDF counts 4,600 tokens a page. A call that uses Anthropic's compaction can have the provider run a summarisation, billed, that the estimate does not include.
- **Prices** are bundled only for Anthropic's models; add others in `depthchart/prices.json`. The estimate cannot know how much of a prompt will be read from the cache, so it prices every input token at the full input rate. The worst case counts the input of a call recorded on another model at 1.35x the count reported for that model (Anthropic says its newer tokenizers count about 30% more tokens for the same text), adds each image and PDF page again at the most the target counts for one, and, for a call from another provider that declares tools, 1,000 tokens for the target's instructions for them.
- **Keys quoted back in disguise.** Depth Chart removes any run of 12 or more characters of a key it knows (your replay keys and the keys your app sends through it) from what it records and writes, wherever a provider quotes it back, whole or in pieces. It cannot find a key an upstream deliberately disguises, such as one encoded or cut into many tiny pieces.
- **A run is not stopped by closing its tab.** Cancel it on its page, or with Ctrl+C for `depthchart replay`. With the cap raised to thousands of requests, a run's page is heavy while the run goes on.
- **One server per folder, with narrow gaps.** A server stuck closing makes `start` and `run` wait about 50 seconds and then refuse. A process on this machine that knows the folder's path can pose as its server. Two very narrow races can still give a folder two servers.
- **Shared machines.** Any process on this machine, including another user's, can fetch the page at `http://127.0.0.1:<port>/` and take the session token from it, and with it read your recordings, start replays with your keys and delete calls. Run Depth Chart only on a machine whose users and processes you trust.
- **This machine only.** Depth Chart answers as `127.0.0.1` or `localhost`, so an app in a container cannot reach it yet. `HTTP_PROXY` and `HTTPS_PROXY` are ignored. Start-up reads at most 32 MB of recordings at a time, however many there are.

## Privacy and safety

- **Local only.** Depth Chart listens on `127.0.0.1` and sends nothing except your app's calls to the provider you configured, and the replays you confirm. No account, no telemetry, no update check. `depthchart feedback` and the app's Feedback link send nothing themselves: they open GitHub's form in your browser, so GitHub sees what its address holds.
- **Keys are never stored.** Your app's key passes through to the provider in the request header and is not written to disk or to a log. A replay key is read from the environment or held in memory for the session, and is sent only to the address configured for its provider, never to an address taken from a recording. Query-string values are stored as `REDACTED` (apart from `api-version` and `beta`), and so are the credential fields an app can put in a request body: key and token fields in any spelling, header bags, and tokens inside tool and MCP server definitions.
- **A key quoted back is blanked too.** Before a recording is written, served or kept, any credential the app sent, any replay key, and any value blanked from the body is replaced with `REDACTED` wherever it appears, in an error or an answer, streamed or not, whole or in pieces. Depth Chart also keeps out of what it stores a header's value when the header's name says it is a credential (auth, token, secret, password, cookie, api-key, a session id or token, `key` as a word, and the like) or the value looks like a key, so a gateway's own key in a header of its own (helicone-auth, cf-aig-authorization, x-portkey-api-key, …) is scrubbed too. A few headers known to hold no credential (Helicone's session name, path and id, `x-api-version`, `Idempotency-Key`) are taken by their value only, and so are OpenRouter's HTTP-Referer and X-Title or Helicone's properties: prompts and answers that mention them are stored as written. A streamed answer that cannot be read, or an error sent as a stream, is not kept as raw text while Depth Chart knows any key; a replayed answer that had a key in it keeps no raw body.
- **Nothing is replayed without your confirmation** of an estimate for exactly those calls and models, within the cap.
- **Recordings can contain user data.** Apart from those fields, a recording holds the request body and the response exactly as sent. If your app puts a secret elsewhere in the body, for example inside a message, it is stored. Recordings stay out of git unless you keep a call as a test case. Deleting a prompt's recordings also removes the prompt and the answers replayed for those calls, so no copy of their text is left behind; it is refused while a replay of those calls is running.
- **Folders you did not record.** A recording without this machine's seal is never trusted as yours (see [Kept cases and trust](#kept-cases-and-trust)).
- **Recorded text is shown as text.** Prompts and answers are never rendered as HTML or followed as links.
- **Symbolic links are refused.** Depth Chart will not start, save a recording or keep a case if `.depthchart`, its recordings folder or `depthchart/cases` is a symbolic link, and it reads no file in `.depthchart/` or `depthchart/` that is one.
- **Web pages cannot reach it.** The browser UI's API needs a per-session token and refuses other origins, and its pages and answers carry `Cross-Origin-Resource-Policy: same-origin`; the proxy refuses requests that come from a browser.
- **A development tool.** Do not put it in front of production traffic.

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
