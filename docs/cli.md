# Command line

Every command and option of `depthchart`. The [README](../README.md) has the quick start, and the [guide](guide.md) what each part does.

`depthchart --help` prints every command with its options; `depthchart <command> --help` prints one.

| Command | What it does |
|---|---|
| `depthchart [start]` | Records the calls your app sends through Depth Chart and shows them in your browser. |
| `depthchart run [options] -- <command...>` | Runs the command with the base URL variables pointing at Depth Chart, records its calls, and exits with the command's exit code (128 + n when signal n stopped it, 127 when it was not found; on Windows, 130 when a second Ctrl+C ended it). Uses the Depth Chart already running for the folder, or starts one for as long as the command runs. |
| `depthchart demo [--dir <path>] [--port <n>] [--no-open]` | Tries the whole flow with no key and no app: starts a fake model provider on this machine, sends a sample app's 19 calls through Depth Chart, and opens the app on them, in demo mode. See [The demo](#the-demo). |
| `depthchart status [--dir <path>] [--json]` | The version, whether Depth Chart is running for the folder and where, and what is stored there, with how many calls were not recorded here. Needs no running server. |
| `depthchart groups [--dir <path>] [--json]` | The prompts recorded: id, name, calls, kept, last seen and models. |
| `depthchart calls <prompt> [--dir <path>] [--json]` | The calls of one prompt, newest first. Give the prompt's id, its name ("..." will do for "…", and so will the name without its final "…"), or the first 12 characters or more of its name. |
| `depthchart replay <prompt> --on <provider:model> [options]` | Replays the prompt's calls on one to three models, after printing the estimate and asking, then prints the depth chart. `replay --help` lists its exit codes. |
| `depthchart trust [--dir <path>] [--yes]` | Seals the folder's recordings an earlier version made on this machine, after saying how many and asking. See [Kept cases and trust](guide.md#kept-cases-and-trust). |
| `depthchart feedback [--bug \| --idea \| --model]` | Prints the address of a new GitHub issue and opens it in your browser, filled in with the Depth Chart version and, for a bug, your OS's name and release and your Node version; nothing else. It sends nothing itself; GitHub sees what the address holds when the form opens. See [Feedback and support](../README.md#feedback-and-support). |
| `depthchart --version` | Prints the version. |

`calls` and `replay` take a prompt by its id, its name or the start of its name (at least 12 characters); when several names fit what you typed, they are listed. With `--yes`, `replay` takes only the exact id or name.

Options:

| Option | Commands | Meaning |
|---|---|---|
| `--port <n>` | start, run, demo | The port to listen on; 4664 by default. Without it, `run` takes any free port when 4664 is taken. `demo` listens on 4665, or any free port when that is taken, and refuses 4664. |
| `--dir <path>` | all but feedback | The project folder, which must exist; the current folder by default. For `demo`, the folder for its recordings: an empty one, or one the demo made; a new one under the temporary folder by default. |
| `--openai-upstream <url>` | start, run, replay | Where OpenAI-format calls go, for example an OpenAI-compatible gateway. The provider's own address by default (for `run`, the app's own `OPENAI_BASE_URL` if it has one). |
| `--anthropic-upstream <url>` | start, run, replay | The same for Anthropic. An address ending in `/v1` is taken as the API's root. |
| `--google-upstream <url>` | start, run, replay | Where replays on Google go: an address ending in `/v1beta` (any other is refused); Google's own by default. |
| `--no-open` | start, demo, feedback | Do not open the browser. |
| `--on <provider:model>` | replay | A model to replay on; the provider is `openai`, `anthropic` or `google`. Up to three. |
| `--limit <n>` | replay | Replay only the n newest calls that can be replayed. |
| `--cap <n>` | replay | The most requests the run may send, retries included: 200 by default, at most 5,000. |
| `--include-repository` | replay | Also replay calls the folder came with, which were not recorded on this machine. |
| `--yes` | replay, trust | Do not ask first. For `replay`, the prompt must then be its exact id or name. |
| `--json` | status, groups, calls, replay | Print JSON on stdout. |
| `--bug`, `--idea`, `--model` | feedback | Which form: a bug (the default), a feature, or a model or provider to support. |

An upstream given as plain `http` to another machine is warned about, since your key would cross the network unencrypted. A Depth Chart already running for a folder keeps its own settings: `run` uses it, and refuses a port flag, and an upstream flag or a base URL variable naming another address than the one it forwards to, since it cannot apply them to it.

`status`, `groups`, `calls` and `replay` say when `.depthchart/groups.json` is damaged or `depthchart/prices.json` was not read. `start` and `replay` stop cleanly when their terminal closes. For the version, use `--version`: `-v` is not an option.

Stopping: when `start` takes a moment to stop after Ctrl+C, it says "Saving recordings before stopping… (press Ctrl+C again to stop now)"; a second Ctrl+C stops it at once, and the recordings still being written may be lost. In `run`, Ctrl+C in the terminal reaches your command directly; if the command is still running 2 seconds later, `run` passes it a SIGINT of its own. A SIGINT sent to `run` alone reaches the command 2 seconds later, if it is still running. Once stopped, `depthchart` (and `run`, when a signal stopped it) says that apps still pointed at it, by the `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` it gave, will fail until you unset those variables or start Depth Chart again. On Windows, see [Windows](windows.md#windows).

### The demo

`depthchart demo` needs no key, no app and no setup. It starts a fake model provider on `127.0.0.1`, at a port the system chooses, and Depth Chart in demo mode on port 4665 (or any free port when that is taken) with every provider, Google's replays included, at the fake. It sends the sample app's 19 calls through it, as `pnpm demo:calls` does, three prompts at a time and counting them on one line in a terminal, then opens the app and prints what to try:

```
Depth Chart demo: fake models, made-up prices, no key needed, nothing billed.

  UI:      http://127.0.0.1:4665
  Folder:  /tmp/depthchart-demo-a1B2c3

Sending a sample app’s 19 calls through Depth Chart…
19 calls recorded, in 6 prompts.

Open a prompt and press Replay.
Pick up to three models, press Estimate, then Run.
The models are fake and the prices made up; nothing leaves this machine.

Press Ctrl+C to stop.
```

- **The folder.** A new one under the system's temporary folder, unless `--dir` names one. `--dir` must name an empty folder, or one the demo made: its mark, `.depthchart/demo.json`, lists the recordings it made there and is sealed with this machine's recording key, and the folder is opened again, without sending the calls twice, only when everything recorded there is in that list. Any other folder is refused, a project's with nothing recorded yet included, and so is `--dir ""`. Like any first use of Depth Chart, the demo uses this machine's recording key, and makes one if there is none.
- **Stopping.** Ctrl+C stops it as it stops `start`, and says where the recordings are and how to open them again, quoted for the shell (on Windows, no ready-to-run line for a folder whose name cmd or PowerShell would read). A temporary folder is said to be one, to delete when you are done. Stopped before its calls are all sent, or by a failure, it takes away a folder it made for itself; in a folder it was given, it says the demo is incomplete, and named again that folder is refused as "a demo that was stopped before its calls were all sent".
- **Nothing real.** It takes every variable a provider's key or address is read from out of its environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `AI_GATEWAY_API_KEY`, `VERCEL_OIDC_TOKEN`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_URL`), gives its server none of the environment, and uses a made-up key. It takes no upstream flag. What it sends to `127.0.0.1` goes there directly, even with Node's env proxy on. The fake answers only the demo's own models, only requests addressed to `127.0.0.1` that no web page made, and keeps nothing it is sent.
- **An app pointed at it by mistake.** Its proxy answers only the demo's own calls: a call with any other key, or on any other model, gets a 401 or 400 in the provider's own shape, "This is the Depth Chart demo: it answers only its own sample calls, on fake models.", and is sent and recorded nowhere. `server.json` says it is the demo: `run` refuses to use it, and `status` and a second `start` say it is the demo. `replay` in a folder the demo made says, before its estimate, that these are the demo's sample calls.
- **Demo mode.** Every page of the app says "Demo: fake models, made-up prices". The model picker offers the fake models alone, a replay on any other model is refused, and the estimate's prices are the demo's own, made up, whatever `depthchart/prices.json` the folder holds.

### One server per folder

One Depth Chart serves a folder at a time, and `.depthchart/server.lock` holds the claim. A second `depthchart start` there says `A Depth Chart server is already running for this folder at http://127.0.0.1:<port>.` and exits; `run` uses the one running. A `run` beside another `run`'s temporary server exits 2: start a shared server with `depthchart start`, then run both commands.

- **A server shutting down** keeps the folder until what it was writing is written; meanwhile `start` and `run` say "Waiting for the Depth Chart that is closing in this folder…", and take the folder once it is done.
- **A server starting** answers 503 "Depth Chart is still starting" to everything but its health check while it reads the folder.
- **A server that does not answer** within 3 seconds is treated as not running; `run` can wait up to about 9 seconds for it. A server paused with Ctrl+Z does not answer either, so resume it with `fg`, or stop it, first.
- **A lock left behind**, such as a crash leaves, is replaced, and the browser says so. If a start cannot replace it, it says why and what to remove.
