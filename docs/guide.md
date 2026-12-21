# Depth Chart guide

How Depth Chart records, groups, replays and compares, what it trusts, what it stores, and how it keeps your keys and data. The [README](../README.md) has the quick start; [cli.md](cli.md) the commands; [windows.md](windows.md) the Windows notes; [limits.md](limits.md) the known limits.

## Try the demo

No API key, no app, no real model, nothing billed. With Node 22 or later:

```sh
npm i -g depthchart-cli
depthchart demo
```

`depthchart demo` starts a fake model provider on this machine and Depth Chart pointed at it, sends a sample app's calls through it, and opens the app on them. The sample app is six made-up prompts for an outdoor gear shop, 19 calls in all; it is in `examples/support-bot`, and the demo sends the same requests its OpenAI and Anthropic SDKs send. The recordings go in a new folder under your temporary folder, which the terminal names; `--dir <folder>` puts them in an empty folder of your choosing. The app opens once all 19 calls are in, at http://127.0.0.1:4665 (another port when that one is taken). Then try a replay: open a prompt, press Replay, pick up to three models, press Estimate, read the estimate, and press Run. Ctrl+C stops the demo and says where its recordings are, and the command that opens them again. Like any first use of Depth Chart, the demo uses this machine's recording key, and makes one if there is none.

Every page says "Demo: fake models, made-up prices", so no screenshot of it passes for real results. The model picker offers only the fake models below, and a replay on any other model is refused. The prices are the demo's own, made up so that its estimates and tables show costs, and not the price of any real model: the estimate says so, in sight.

The demo reaches only its own fake provider, on `127.0.0.1` at a port the system chooses, which keeps nothing it is sent. It takes every variable a provider's key or address is read from out of its environment, gives its server none of the environment, and uses a made-up key for OpenAI, Anthropic and Google alike; it takes no upstream flag. An app pointed at the demo by mistake gets an error saying it is the demo, and nothing it sends goes anywhere or is kept. [cli.md](cli.md#the-demo) lists the variables, the options and which folders the demo takes.

The fake provider answers like OpenAI, Anthropic and Google, and changes its answer by the model's name. In the demo each model also takes a fixed time to answer, so their speeds compare as real models' would.

| Model | What it does | Time to answer in the demo |
|---|---|---|
| `fake-small` | The normal answer, the one the sample app records | 400 ms |
| `fake-terse` | Keeps the first six words of the answer | 250 ms |
| `fake-wordy` | Gives the answer three times: an answer asked to be JSON is then no longer valid JSON, so it is flagged | 900 ms |
| `fake-json-broken` | Drops the last character of an answer that was asked to be JSON | 350 ms |
| `fake-other-tool` | Calls a tool named `other_tool` instead of the one it was offered | 450 ms |
| `fake-slow` | Waits 300 ms longer before answering | 300 ms more |
| `fake-flaky` | Answers every third request to it with a 500 error. A replay tries a failed request again, so these come back as answers, not failures | 400 ms |

On the prompt that extracts invoice fields as JSON, for example, `fake-terse` cuts each answer to its first six words; these JSON answers are short enough to come through whole, so all three are the same. `fake-json-broken` drops the last character of every answer that was asked to be JSON, so all three are flagged as invalid JSON.

### From a copy of the repository

For contributors, the same demo runs in pieces from a copy of [this repository](https://github.com/JayGadhia1/depthchart), with Node 22 or later and [pnpm](https://pnpm.io). `pnpm build`, then `pnpm depthchart demo` runs the command from the source; or, to see each part:

```sh
git clone https://github.com/JayGadhia1/depthchart.git
cd depthchart
pnpm install
pnpm build
pnpm demo:fake        # terminal 1: a fake model provider, and Depth Chart pointed at it, in demo mode
```

Then, in a second terminal:

```sh
pnpm demo:calls       # the sample app sends its 19 calls through Depth Chart, with the official SDKs
pnpm demo:replay      # replays one of its prompts on two fake models
```

`pnpm demo:calls` runs the sample app in `examples/support-bot`. Its calls appear in the browser as they happen, grouped into six prompts.

`pnpm demo:replay` takes the prompt that extracts invoice fields as JSON and replays its three calls on `fake-terse` and `fake-json-broken`. It first prints the estimate and where the requests will go, and asks before it sends anything. Answer `y`, and it ends with the depth chart:

```
MODEL                    COST / 1K CALLS  MEDIAN TIME  SAME  DIFFERS  FLAGGED  FAILED
fake-small (recorded)              $0.20       403 ms     -        -        -       -
openai:fake-terse                  $0.10       258 ms     3        0        0       0
openai:fake-json-broken            $0.05       353 ms     0        0        3       0
```

`pnpm demo:replay` reads the demo's made-up prices from `examples/support-bot/depthchart/prices.json`, as it would a project's own: since Depth Chart has no price of its own to check them against, its estimate says "not checked" beside each. `pnpm demo:fake` also prints the same replay as a command for the built CLI, ready to copy. A fake model's name can carry several of the behaviours above, as in `fake-terse-slow`, which `pnpm demo:replay` takes and the app in demo mode does not.

Try others with `pnpm demo:replay "<prompt name>" --on <provider:model> --on …`, for example `pnpm demo:replay "You help customers of Acme Outdoor Gear with questions…" --on anthropic:fake-other-tool`. The prompt names are in the browser and in `node dist/cli.js groups --dir examples/support-bot`.

These scripts reach only the fake provider, on `127.0.0.1:4663`. `pnpm demo:fake` gives Depth Chart a made-up key for OpenAI, Anthropic and Google and points all three at the fake; `pnpm demo:replay` does the same. Neither reads a key or an address from your shell, and neither accepts a flag that could point it elsewhere. If port 4663 is taken, set `DEPTHCHART_FAKE_PORT` to another port for both. The sample app uses a real key only when `DEPTHCHART_DEMO_OPENAI_MODEL` or `DEPTHCHART_DEMO_ANTHROPIC_MODEL` names a model; real mode makes real calls, billed to your key, and needs Depth Chart started with `pnpm demo:real`, which forwards to the real providers. Through `pnpm demo:fake` your key would reach only the fake provider, so the sample app checks first and refuses.

## Recording

`depthchart run -- <command>` starts Depth Chart, runs your command with the base URL variables pointing at it (the four in [the table](../README.md#what-each-library-needs)), and stops when your command does. Calls go on to wherever they would have gone without Depth Chart: the address your app's own variable named, or the provider's. If both of a provider's variables name different addresses (`OPENAI_BASE_URL` and `OPENAI_API_BASE`, or `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_URL`), `run` stops and names both: unset one, or pass the upstream flag. Your API key stays in your app and passes through.

When the command ends, `run` says how many calls it recorded ("19 calls recorded."), or "No calls recorded: check that your app uses OPENAI_BASE_URL or ANTHROPIC_BASE_URL.", then how to name a prompt yourself, and exits with the command's own exit code.

Or keep Depth Chart running on its own and point your app at it:

```sh
depthchart                # in your project's folder; opens the browser
```

If your app sends through an HTTP proxy named in its environment (Node's `NODE_USE_ENV_PROXY=1` with `HTTP_PROXY`, for example), add `127.0.0.1` to `NO_PROXY` when you set its base URL yourself, or its calls, key included, go to that proxy on their way to Depth Chart. `depthchart run` adds it for you.

Your app gets exactly the response the provider sent, streaming included, and if recording a call fails, the call itself still succeeds. Recorded: OpenAI Chat Completions, OpenAI Responses and Anthropic Messages. Other endpoints are forwarded without being recorded. Google is a replay target only.

While it runs, `depthchart` and `depthchart run` print one line, starting "Depth Chart:", for each kind of problem (an upstream it cannot reach, a stream that broke, a folder it cannot write, a request to a path it does not forward, `.depthchart` deleted), at most once a minute. A request from a web page (one carrying Origin or a browser's Sec-Fetch headers) to a path Depth Chart does not forward gets 403, and no line in the terminal. If `.depthchart` is deleted while Depth Chart runs, it makes the folder again, with its lock and `server.json`; the calls deleted with it are gone. A start that cannot write its folder says so and suggests `--dir`, and starting in your home folder or at `/` prints a warning, since every app pointed there lands in one `.depthchart`.

### In the browser

- **All prompts** lists every prompt: the model it uses (the starter), the closest other model tried on it with how many answers were the same, its calls, its kept test cases, and when it was last called.
- **A prompt** has three tabs. **Models** is the depth chart: the starter, then each model tried, closest answers first, with how many answers were the same, differ or are flagged, Words changed (the median share of words removed or added in the answers that differ), the cost per 1,000 calls and the median time, each beside the starter's. On a prompt nothing has been replayed on yet, it proposes the cheapest priced model from the starter's provider as a next step. **Calls** lists the recorded calls; select one to see its request, its answer and its details, and to keep it as a test case. **Runs** lists the replays of this prompt. Click the prompt's name in the top bar to rename it.
- **The Compare menu** at the right of a prompt's tab row sets what its answers are compared on: the whole answer, the first line (for a label or a yes/no followed by a reason), JSON fields, or tool calls. Changing it sends nothing; the verdicts are worked out again from what is stored.
- **A run** shows calls down and models across. Select a cell to see the recorded answer and the replayed one side by side, with the changed words marked, and under the replayed one what could not be carried over to that model, what Depth Chart set itself (such as an output limit Anthropic needs), and what the target's library changed. While a run goes, its page and the list of runs count the answers, the failures and the requests sent, also for a replay started from the command line. In the grid's summary, First error gives each model's first failure, and After it says when nothing more was sent to a model whose provider refused the key.
- **Status** shows what Depth Chart has seen since it started: where calls go, with the calls and errors since start, and the last error with when it happened; where each key comes from (never the key); what is stored, with the calls the folder came with and a Trust them button (see [Kept cases and trust](#kept-cases-and-trust)); whether the recording key is for this session only; and recent notices.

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

A model with no price shows "unknown", and the fold gives an example entry for it in `depthchart/prices.json`. When no provider's count vouches for a call's tokens (a kept case this machine did not keep, a call not recorded here, or a recording made here with no counts of its own), the worst case counts each byte of the request's text as a token, with allowances for its images and tools, and each PDF at the most pages a provider accepts (600, or 1,000 for Google). A PDF whose pages Depth Chart cannot count (none shows, or they sit in a stream it cannot read) is counted, in the most it can cost, at the most pages the target's provider takes. The worst case also prices what an Anthropic request asks for above the base rate: a cache write (2x the input rate for an hour, 1.25x for five minutes), US-only inference (1.1x on Claude 4.6 and later models; Claude Haiku 4.5 rejects it), and 1,000 tokens for each reasoning item stored with the provider; and Claude Haiku 5.5's higher prices for a prompt that may be over 100,000 tokens.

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

**Keep as test case** moves one call to `depthchart/cases/`, a folder meant to be committed, after asking in the app's own dialog. Its group's name goes with it, so a fresh clone shows the case in the group its saved name says. This machine notes each case it keeps in `.depthchart/kept.json`, sealed with your key (see below), so the estimate costs a case you kept, unchanged since, as the recording it was. A case this machine did not keep, such as one a repository brought, or one edited since, is a file anyone could have written: the estimate never believes its token counts, and says the call comes from a kept case.

Every call Depth Chart records is sealed with a key kept in your own config folder (`~/.config/depthchart`, or `$XDG_CONFIG_HOME/depthchart`; `%APPDATA%\depthchart` on Windows), never in the project. A recording in `.depthchart/recordings` without this machine's seal, such as one a cloned repository committed, counts as not recorded here: its prompt is marked "not recorded here" (in the app, under its own heading in the sidebar), and it is costed as a kept case is, never grouped with your own calls or kept as a test case, and left out of replays unless you pass `--include-repository` or tick "Include the calls that came with the folder" in the replay dialog. The app, the terminal and `depthchart status` say how many there are.

**Upgrading from 0.2:** recordings made by 0.2 have no seal. If this machine recorded them, stop Depth Chart and run `depthchart trust` in the folder, or press Trust them on the app's Status page: either says how many it will seal and asks first. Your prompts, the names you gave them and their runs are kept meanwhile, and come back when you do; until then the list of prompts says "replayed, recordings not trusted yet" for a prompt whose calls were replayed.

```sh
depthchart trust
```

```
19 recordings were not made on this machine, so replays leave them out.
Trusting them seals them as made here, so the estimate believes their token counts and replays include them. Do this only if this machine made them (with Depth Chart 0.2 or earlier), never for recordings from a repository or an archive.
Seal them as recorded on this machine? [y/N] y
Sealed 19 recordings as recorded on this machine.
```

`trust` refuses when git tracks the recordings (they came with the repository), when `.depthchart` holds a git repository of its own (a submodule, or one planted there), when the recordings are under a name Depth Chart never writes (another case, or letters a file system folds, such as `.DepthChart/Recordings` or `recordingſ`), or when git cannot say. Never trust recordings that came with a repository or an archive.

Depth Chart will not use a config folder inside the project folder (`XDG_CONFIG_HOME` pointed into it), where a repository could put a key of its own: it uses a key for this session only, and says so. Started in your home folder, it uses your own key, unless git tracks the key file there. While a key is for this session only, `depthchart status` says so and `depthchart trust` will not seal anything.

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
