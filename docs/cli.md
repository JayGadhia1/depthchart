# Command line

Every command and option of `depthchart`. The [README](../README.md) has the quick start, and the [guide](guide.md) what each part does.

`depthchart --help` prints every command with its options; `depthchart <command> --help` prints one.

| Command | What it does |
|---|---|
| `depthchart [start]` | Records the calls your app sends through Depth Chart and shows them in your browser. |
| `depthchart run [options] -- <command...>` | Runs the command with the base URL variables pointing at Depth Chart, records its calls, and exits with the command's exit code (128 + n when signal n stopped it, 127 when it was not found; on Windows, 130 when a second Ctrl+C ended it). Uses the Depth Chart already running for the folder, or starts one for as long as the command runs. |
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
| `--port <n>` | start, run | The port to listen on; 4664 by default. Without it, `run` takes any free port when 4664 is taken. |
| `--dir <path>` | all but feedback | The project folder, which must exist; the current folder by default. |
| `--openai-upstream <url>` | start, run, replay | Where OpenAI-format calls go, for example an OpenAI-compatible gateway. The provider's own address by default (for `run`, the app's own `OPENAI_BASE_URL` if it has one). |
| `--anthropic-upstream <url>` | start, run, replay | The same for Anthropic. An address ending in `/v1` is taken as the API's root. |
| `--google-upstream <url>` | start, run, replay | Where replays on Google go: an address ending in `/v1beta` (any other is refused); Google's own by default. |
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

Stopping: when `start` takes a moment to stop after Ctrl+C, it says "Saving recordings before stopping… (press Ctrl+C again to stop now)"; a second Ctrl+C stops it at once, and the recordings still being written may be lost. In `run`, Ctrl+C in the terminal reaches your command directly; if the command is still running 2 seconds later, `run` passes it a SIGINT of its own. A SIGINT sent to `run` alone reaches the command 2 seconds later, if it is still running. Once stopped, `depthchart` (and `run`, when a signal stopped it) says that apps still pointed at it, by the `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` it gave, will fail until you unset those variables or start Depth Chart again. On Windows, see [Windows](windows.md#windows).

### One server per folder

One Depth Chart serves a folder at a time, and `.depthchart/server.lock` holds the claim. A second `depthchart start` there says `A Depth Chart server is already running for this folder at http://127.0.0.1:<port>.` and exits; `run` uses the one running. A `run` beside another `run`'s temporary server exits 2: start a shared server with `depthchart start`, then run both commands.

- **A server shutting down** keeps the folder until what it was writing is written; meanwhile `start` and `run` say "Waiting for the Depth Chart that is closing in this folder…", and take the folder once it is done.
- **A server starting** answers 503 "Depth Chart is still starting" to everything but its health check while it reads the folder.
- **A server that does not answer** within 3 seconds is treated as not running; `run` can wait up to about 9 seconds for it. A server paused with Ctrl+Z does not answer either, so resume it with `fg`, or stop it, first.
- **A lock left behind**, such as a crash leaves, is replaced, and the browser says so. If a start cannot replace it, it says why and what to remove.
