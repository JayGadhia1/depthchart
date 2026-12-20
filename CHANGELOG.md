# Changelog

Every change a user of Depth Chart can notice is written down here. The form follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version numbers follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The version headings are plain: there is no public release page to link them to yet.

## 0.2.4 - 2026-12-20

### Added

- A contact address, jay@depthchart.dev, for security reports and anything that should not be public.

## 0.2.3 - 2026-12-17

### Changed

- The website is now https://depthchart.dev; the old Railway address and www redirect there.

## 0.2.2 - 2026-12-17

### Added

- The landing page shows a preview image when its link is shared.
- The website is linked from the package page.

### Fixed

- A command whose output is cut short by a closed pipe, such as `| head`, now stops quietly instead of printing a crash. It ends with the exit code it would have had. A running `depthchart start` whose terminal is gone keeps serving and recording.

## 0.2.1 - 2026-12-17

The first version on npm, as `depthchart-cli` (0.2.0 was never published). It adds ways to report a bug or ask for a feature from the first day.

### Added

- **`depthchart feedback`** prints the address of a new GitHub issue and opens it in your browser: the bug form by default, `--idea` for a feature, `--model` for a model or provider. The form is filled in with the Depth Chart version and, for a bug, your OS's name and release and your Node version, and nothing else: no folder, prompt, recording or key. The command sends nothing itself. It opens GitHub's form in your browser, so GitHub sees what the address holds (the version and, for a bug, the OS and Node version); nothing is posted until you submit it. `--no-open` prints the address only.
- **A Feedback link** at the right of the app's status bar, after the version, opens the bug form with the version filled in, in a new tab that is given no referrer and no way back to the app; GitHub sees the version when the form opens. The app itself makes no new request, and its content security policy is unchanged.
- **Issue forms** for a bug, a feature, and a model or provider to support, each saying never to paste an API key, and to paste only prompts or recordings you are free to share. Questions go to Discussions and security problems to a private report; where GitHub offers no private report, a "Security contact" form opens an issue that asks for a private way to send one, with no details.
- **SECURITY.md** says how to report a security problem privately and what is in scope: keys, the local server and its browser boundary, recordings and kept cases, where requests go, and the estimate's guard on what a replay sends. **CONTRIBUTING.md** says how to set up, test and open a pull request.

### Changed

- On Windows, Depth Chart opens the browser with `rundll32 url.dll,FileProtocolHandler` instead of `cmd /c start`, which ended an address at its first `&`. It names `rundll32.exe` by its full path in `System32`, so a file of that name in the current folder cannot stand in for it.
- The browser is opened only for a plain `http` or `https` address: printable ASCII, with no space and no quote. Anything else is printed and not opened.

## 0.2.0 - 2026-12-17

Replay and compare: the second half of what Depth Chart is for.

### Added

- **On npm**, as `depthchart-cli`: `npm i -g depthchart-cli` installs the `depthchart` command, and `npx depthchart-cli` runs it without installing. Node 22 or later.
- **Replay.** Replay a prompt's recorded calls on up to three other models at once, from the prompt's page or with `depthchart replay`. A call goes out in its own API format when the provider matches, and is converted to OpenAI, Anthropic or Google's format when it does not. What Depth Chart could not carry over is noted on the answer, what it set itself (an output limit Anthropic needs, say) has its own line, and what the target's own library then changed (an output cap, say) is listed apart. Calls that cannot be replayed are listed and never sent: background calls, calls that continue an earlier response, provider-hosted tools, MCP servers, stored prompt templates, `item_reference` inputs, files given by `file_id`, Anthropic file sources and `container`, documents and files given by URL, and any part Depth Chart cannot cost before sending (anything but text, an image, a PDF, a text file or audio: Office files, and Anthropic `fallback` and `tool_reference` blocks, among them), which the reason names. A kept case is also refused when it asks for a beta feature Depth Chart cannot cost, for `fallbacks`, or for Responses reasoning given only by its id. Nothing is sent that the estimate did not cost.
- **Retries.** A replay tries a request again, up to three attempts in all, when the provider answers 429, 500, 502, 503 or 529, or the connection fails before any answer; it waits as long as the provider's `retry-after` asks (at most 30 seconds), or half a second doubling. A request that timed out after 300 seconds, or whose answer was cut off part way, is not tried again, since the provider may have done the work.
- **Cancel.** A run going on in the browser can be cancelled from its page; `depthchart replay` cancels on Ctrl+C. Answers already in are kept. The run says it was cancelled, and how many requests were already on their way: sent, perhaps billed, and their answers not kept. A run started in the browser keeps going when its tab is closed, and its page says so beside Cancel.
- **An estimate before anything is sent.** Requests, tokens and cost per model, where each provider's requests will go, and which keys are missing. Below it, one line per fact that applies: the most the run could cost if every answer ran to its output limit (or that a call sets none, so nothing bounds it), with how much of that PDFs make up and what it allows for above the base rate (cache writes, US-only inference, reasoning stored with the provider, Claude Haiku 5.5's prices for long prompts); the most requests it can send with retries; which calls come from kept cases; which recorded fewer input tokens than their request holds (the request is counted instead); and what it assumed for images and documents. Nothing is sent until that estimate is confirmed, and a run sends exactly the calls it counted: a call that changed since is not sent. A run sends at most 200 requests unless the cap is raised, to at most 5,000; the cap counts each request once, and retries come on top.
- **Compare.** Each answer is counted once: the same as the recorded one, differs, flagged (invalid JSON, missing or extra keys, a different, missing or unexpected tool call, refused, cut off, empty, much longer or much shorter), not measured, or failed. "The same" means the text reads the same, whitespace aside (case, punctuation and word order count), with the same tool calls in any order. Each model gets its cost per 1,000 calls and its median time next to the model the app uses today, whose figures count only its calls that succeeded.
- **The depth chart.** The home screen lists every prompt with the model its calls use (the starter) and the closest other model tried on it. A prompt's page has three tabs: Models (the starter, then each model tried, closest answers first), Calls, and Runs. A run's page shows calls down and models across, and the recorded answer beside the replayed one with the changed words marked. Where two models share an id (`fake-small` recorded and `fake-small` on Google), the provider is shown beside it, in the browser and in the command line's chart. A run whose prompt was deleted is named "Deleted prompt" and offers no prompt to open.
- **Keys for replays** come from `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and `GOOGLE_GENERATIVE_AI_API_KEY`, or are typed into the replay dialog and held in memory for the session. A key is never written to disk, a log or a page, and goes only to the address configured for its provider. A key that is set but cannot be used is named, with the reason.
- **Prices** from a bundled table with the date each was checked, or from your own `depthchart/prices.json`. A model with neither shows "unknown". A price from the project's file, which a cloned repository can bring, is labelled "not checked" when there is no bundled price to compare it with, and "lower than Depth Chart's price" when it is below the bundled one.
- **Command line.** `depthchart run -- <command>` runs your app with both base URLs pointing at Depth Chart; `status`, `groups` and `calls` read a project folder with no server running; `replay` estimates, asks, replays in its own process and prints the depth chart; `--version` and `--help` for every command.
- **Status page** (`#/status`) and `GET /api/status`: the server's version, uptime, folder and address; for each provider where calls are forwarded, with the calls, errors, last call, and last error with when it happened; where each replay key comes from (never the key); what is stored and its size on disk; recent notices. It shows only what Depth Chart has observed and sends nothing to test a connection.
- **Go to prompt or run**, from the sidebar or with Cmd+K / Ctrl+K.
- **A replay demo with no real model.** The fake provider answers differently by model name: `fake-terse`, `fake-wordy`, `fake-json-broken`, `fake-other-tool`, `fake-slow` and `fake-flaky`. `pnpm demo:fake` gives Depth Chart made-up keys for all three providers and sends everything, Google included, to the fake on this machine; `pnpm demo:replay` replays a sample prompt on two of the fake models. The fake marks every answer, so the demo replay refuses a server on the fake's port that is not the fake. The sample app's folder has made-up prices for the fake models, so the demo shows costs, and in the demo each fake model answers in a fixed, realistic time (`fake-small` 400 ms, `fake-terse` 250 ms, `fake-wordy` 900 ms), so its speeds compare as real models' would.
- **One server per folder.** `.depthchart/server.lock` holds a folder for the Depth Chart serving it. A second `start` there names the address of the one running; a `run` beside another `run`'s temporary server exits 2 and says to start a shared server. A lock no server answers for is replaced, with a notice. A server shutting down keeps its folder until what it was writing is written, and `start` and `run` wait for it ("Waiting for the Depth Chart that is closing in this folder…"); a server starting or shutting down answers 503 to anything but its health check.

### Changed

- **New name.** Sapphire is now Depth Chart. The command is `depthchart`, recordings live in `.depthchart/`, kept cases in `depthchart/cases/`, the prompt header is `x-depthchart-prompt` and the sample app's variables are `DEPTHCHART_DEMO_*`. From the 0.1.0 preview: Depth Chart does not read its `.sapphire/` or `sapphire/cases/` folders, and when it finds only those, the browser, `start`, `run` and `status` say how to move them.
- **New look.** An app frame with a sidebar, a top bar, panes that scroll on their own and a status bar showing the recording state, the address, the calls recorded, the size on disk, where calls go and the version. Rows and tables instead of cards, light and dark themes that follow the system, and the Inter and JetBrains Mono fonts served by Depth Chart itself.
- **Grouping.**
  - Words are found with the platform's word segmenter, so prompts in languages written without spaces now group.
  - A system prompt of 20 words or more also matches on its first or last 20 words, so retrieved text or a date at one end no longer gives every call a group of its own.
  - Calls with no system prompt match on the lead of their first message (the text before its first colon or line break), its last line, or identical text. Sharing three words is no longer enough, so unrelated chat questions stop being grouped together.
  - A colon ends that lead only when whitespace follows it, so messages that open with a link or a time ("https://…", "At 10:30 …") are not grouped by it.
  - A catch-all group is named after its short system prompt, and is no longer numbered after the old ones.
  - A chatbot's conversations, their later turns and a tool loop's rounds included, stay one prompt, instead of making a prompt per conversation; so does one that opens with the app's own greeting. A conversation's later turns join the prompt its first message started, few-shot calls group by their examples, and chats whose instructions are their first message stay one prompt.
  - A long agent task or chat no longer slows recording or start-up down.
  - Thousands of different long system prompts no longer slow recording or start-up down: 4,000 of them load in under a second. Past 200 of them for one endpoint, Depth Chart suggests, once, naming prompts with `x-depthchart-prompt`.
  - A merge holds: calls merged into a prompt, "Other calls" included, are never taken out again by later calls, and an old link to the merged prompt opens the one that holds its calls, with its runs.
  - A name in `x-depthchart-prompt` outside ASCII, sent as UTF-8, is read as UTF-8.
- **Prices, checked against Anthropic's pricing page on 17 December 2026.**
  - The bundled prices name [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing) as their source and show the date they were checked, 17 December 2026.
  - The long-context beta (`context-1m`) no longer adds 2x input and 1.5x output to the most a replay can cost: Anthropic now charges its standard rates across the whole 1M-token window of Claude 4.6 and later models, except Claude Haiku 5.5, which is priced by prompt length.
  - US-only inference (`inference_geo`) adds 1.1x only on models that accept it: no longer on Claude Haiku 4.5, which rejects it, and still on every other model, known or not. Besides the most a replay can cost, it now adds 1.1x to the cost of an answer or a recorded call whose request set it.
  - Claude Haiku 5.5 has a price: $0.10 and $0.50 per million input and output tokens for prompts up to 100,000 tokens, and $0.50 and $2.50 for the whole request over that, cache reads and writes counted. The estimate also takes the higher price for a count of its own from 70,000 tokens, and the most a replay can cost takes it when the count it prices is over 100,000; a line under the estimate says so.
  - The most a replay can cost counts the input of a call recorded on another model at 1.35x the count reported for that model, adds each image and PDF page again at the most the target counts for one and, for a call from another provider that declares tools, 1,000 tokens for the target's instructions for them, and never counts it below Depth Chart's own count of the request; a call on the same model counts as reported, or by Depth Chart's own count if that is more. Anthropic says its newer tokenizers count about 30% more tokens for the same text than its earlier ones; Depth Chart allows 35% for any change of model. A line under the estimate says so.
  - A call that ran in fast mode, as its usage says or, where the usage names no speed, as its request asked, costs the fast-mode prices ($16 and $80 per million on Fable 5.2 and Mythos 5.2, $8 and $40 on Opus 5.5, $10 and $50 on Opus 5), and "unknown" on any other model. A replay never asks for fast mode, so its estimate stays at the standard prices; each answer says `speed` was dropped, and a run whose recorded calls ran in fast mode says their times and costs, at fast-mode prices, do not compare like for like (their times only, where the cost is unknown).
  - A replay of a call recorded here drops `fallbacks`, and the fast-mode and fallback betas, and the answer says so: a fallback would run a refused request again on another model, at that model's prices.
  - The cache reads and writes Anthropic reports are priced at the model's own rates in the cost of an answer, of a run's recorded calls and on the depth chart: a cache hit at 0.025x to 0.1x the input rate, by model, and a write at 1.25x (five minutes) or 2x (an hour, or when the usage does not say). The estimate still prices every input token at the full input rate.
- **Deleting a prompt's recordings** also removes the answers replayed for those calls, so no copy of their text is left in a run. A run left with none is removed, and one left holding only kept cases that no prompt holds is named "Deleted prompt". It is refused while a replay of those calls is running, and a delete that stops partway says how many were deleted, their answers removed with them.
- **`depthchart run`** says how many calls it recorded, or that none were and which variables to check. It exits with 128 + n when a signal n stopped the command and 127 when the command was not found. Ctrl+C in a terminal reaches the command directly, and `run` passes on a SIGINT of its own only if the command is still running 2 seconds later; a SIGINT sent to `run` alone reaches it after 2 seconds. An upstream flag naming the address the running server already uses is accepted.
- **`replay --limit n`** takes the n newest calls that can be replayed.
- **`depthchart start`** says "Saving recordings before stopping… (press Ctrl+C again to stop now)" when stopping takes a moment; a second Ctrl+C stops it at once.
- Times under 0.1 s are shown in milliseconds, and a time difference under 50 ms gets no percentage. A cost difference that rests on estimated token counts is written without a `~` before its sign ("−60%", not "~−60%"), and says so when pointed at.
- The size on disk counts replay runs as well as recordings and kept cases.
- `pnpm demo:fake` takes only `--port` and `--no-open`. It used to pass any other flag on to Depth Chart, so an upstream flag could send the demo's calls elsewhere.
- The sample app in fake mode sends only to this machine: an `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` naming another machine is ignored, and it says so. In real mode it refuses to start when its address leads to the fake provider, where your key would go.

### Fixed

- **A key quoted back is not kept.** A key or credential that a provider quotes back, in an error or an answer, streamed or not, is replaced with `REDACTED` before a recording is written, served or kept, and so are the replay keys, the values blanked from the body and the credentials apps sent this session. The call's notes say so. Recordings from 0.1.0 are cleaned when they are shown or kept. Credential fields are blanked in any spelling, and so are tokens in an MCP server's URL (user info, query, fragment and long letter-and-digit path segments).
- **A file in the project cannot hang or exhaust Depth Chart.** Every file it reads from `.depthchart/` and `depthchart/` (a recording, a kept case, a run's file, `groups.json`, `server.json`, `prices.json`) is refused when it is a symbolic link, not a regular file, or over its size limit (1 MB for the small files, 25 MB for the others), and skipped with a notice saying which and why. A `depthchart/prices.json` that was not read is reported in the browser and by `status`, `groups`, `calls` and `replay`. A damaged `groups.json` is reported by the same commands. A call over 25 MB, or with an answer over 20 MB, is forwarded as usual and not recorded, with a notice naming the limit.
- **A server cannot be mistaken for another.** A `.depthchart/server.json` or lock naming another project's server is ignored; `/healthz` names the folder it serves by a hash, never the path. A server answers 503 "Depth Chart is still starting" while it reads the folder.
- `x-sapphire-prompt` is no longer forwarded to the provider.
- The estimate cannot be talked down by its calls: a kept case, or a recording whose input count is far below what its request holds, is counted by its request; text shaped like an image is counted as text; images are counted in every content list a provider reads, tool outputs included; an inline PDF counts 4,600 tokens a page, and in the worst case a PDF that no provider's count vouches for counts at the most pages a provider accepts (600, or 1,000 for Google) whatever it shows. The worst case also counts each byte of such a request as a token, allows for the tools a request describes, and for an Anthropic request's cache writes, US-only inference and reasoning stored with the provider. Images in tool results are not sent to OpenAI models, and not counted for them either. `image/jpg` is read as JPEG.
- A converted call with no recorded output limit asks Anthropic, which needs one, for 16,000 tokens, and says so, instead of being cut short by the library's default. Unknown request fields are named on the answer cut short, at most 20 in all, with the rest counted; a dropped `anthropic-beta` or `openai-beta` header is noted.
- The recorded model's cost and times on a run count only its calls that succeeded, as the depth chart does, and its price says where it came from.
- Two models whose names differ only in case, slashes or spaces (`a/b` and `a-b`) are two models: the replay dialog takes them both, and their answers are kept apart.
- The compare pane keeps the space between a kept word and the words the other answer left out ("Your site", not "Yoursite"), and shows each answer with its own spacing.
- A replay started from the command line appears in an open browser within about 2 seconds, and so does its end.
- `start` and `replay` stop cleanly when their terminal closes. `--dir` naming a folder that does not exist is refused, and `-v` says to use `--version`.
- The UI and API answer with `Cross-Origin-Resource-Policy: same-origin`.
- An upstream address is never repeated in an error message, since it can carry a key in its user info or query.
- A host that only starts with "127." (such as `127.example.com`) is no longer taken for this machine, so it gets the plain-http warning.
- One server per folder holds when several starts race on a stale lock, when a leftover `.depthchart/server.lock.replacing` is dated in the future, or when the lock or `server.json` is a folder; a start that cannot take the lock says why. A health check that redirects or answers with a page that is not Depth Chart's is another server, said at once.
- An MCP server URL with control characters or Unicode spaces around it is cleaned like any other.
- Start-up reads at most 32 MB of recordings at a time, and a file system that reads in short pieces is read whole.
- An address of a prompt that is gone settles on "no calls any more" instead of loading for ever.
- The size on disk skips a file it cannot read, such as a link that loops, instead of failing.

## 0.1.0 - 2026-12-16

A private preview under the working name Sapphire, never published: recording, grouping and the browser UI, without replay.
