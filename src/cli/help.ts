import type { Command } from './args.js';

const SECTIONS: Record<Command, string> = {
  start: `depthchart [start] [options]
  Records the model calls your app sends through Depth Chart, and shows them in your browser.
  To name a prompt yourself, send the header x-depthchart-prompt: <name> with its calls.

  --port <n>                  Port to listen on (default 4664)
  --dir <path>                Project folder; recordings go in <path>/.depthchart (default: current folder)
  --openai-upstream <url>     Where OpenAI-format calls are forwarded (default https://api.openai.com/v1)
  --anthropic-upstream <url>  Where Anthropic-format calls are forwarded (default https://api.anthropic.com)
  --google-upstream <url>     Where replays on Google go (default https://generativelanguage.googleapis.com/v1beta)
  --no-open                   Do not open the browser`,

  run: `depthchart run [options] -- <command...>
  Runs the command with OPENAI_BASE_URL and ANTHROPIC_BASE_URL pointing at Depth Chart, so its
  model calls are recorded, and exits with the command's exit code. Uses the Depth Chart already
  running for the folder, or starts one for as long as the command runs.
  To name a prompt yourself, send the header x-depthchart-prompt: <name> with its calls.

  Calls are forwarded where they would have gone without Depth Chart: to the address the command's
  own OPENAI_BASE_URL or ANTHROPIC_BASE_URL named, if it had one, unless an upstream flag says
  otherwise. A Depth Chart already running keeps its own settings: with one running, the flags
  and a different address in those variables are refused.

  --port <n>, --dir <path>, --openai-upstream <url>, --anthropic-upstream <url>,
  --google-upstream <url>     As for start`,

  demo: `depthchart demo [--dir <path>] [--port <n>] [--no-open]
  Tries Depth Chart with no key and no app. Starts a fake model provider on this machine, sends a
  sample app's 19 calls through Depth Chart, and opens it in your browser to replay them. The
  models are fake and the prices made up: nothing leaves this machine, and nothing is billed.
  Keys and provider addresses in your environment are never read. Like any first use of Depth
  Chart, it uses this machine's recording key, and makes one if there is none.

  --dir <path>                Folder for the demo's recordings: an empty one, or one the demo made
                              (default: a new one in the temporary folder)
  --port <n>                  Port to listen on (default 4665, or any free port when it is taken;
                              never 4664, where apps look for a real Depth Chart)
  --no-open                   Do not open the browser`,

  status: `depthchart status [--dir <path>] [--json]
  The version, whether Depth Chart is running for the folder and where, and what is stored there:
  Recordings (the calls, how many are kept as test cases, and in how many prompts), Runs (the
  replays), Size (on disk) and any files that could not be read. Needs no running server.

  --dir <path>                Project folder (default: current folder)
  --json                      Print it as JSON instead`,

  groups: `depthchart groups [--dir <path>] [--json]
  The prompts recorded, each a group of calls, one line each: ID and NAME (either names the prompt
  for calls and replay), CALLS, KEPT (calls kept as test cases), LAST SEEN (the newest call) and
  MODELS (the models the calls were made on).

  --dir <path>                Project folder (default: current folder)
  --json                      Print the prompts as JSON, as the app reads them`,

  calls: `depthchart calls <prompt> [--dir <path>] [--json]
  The calls of one prompt, newest first, one line each: ID, RECORDED (when), MODEL, STATUS (the
  provider's HTTP status), TOKENS (input / output; ~ where Depth Chart estimated them), TIME, KEPT
  (kept as a test case) and PREVIEW (the start of the first user message).
  <prompt> is the prompt's id, its name ("..." will do for "…", and so will the name without
  its final "…"), or the start of its name, at least 12 characters, that no other name has.

  --dir <path>                Project folder (default: current folder)
  --json                      Print the calls as JSON, as the app reads them`,

  replay: `depthchart replay <prompt> --on <provider:model> [--on ...] [options]
  Replays the prompt's calls on one to three other models, then prints for each model the cost per
  1,000 calls, the median time, and how many answers are the same, differ, are flagged, could not
  be measured (shown only when there are any) or failed. Each answer sent is counted once, so a
  flagged answer is not also counted as differing.
  The estimate is printed first, and nothing is sent until you answer yes.

  --on <provider:model>       A model to replay on; the provider is openai, anthropic or google
  --limit <n>                 Replay only the n newest calls
  --cap <n>                   The most requests the run may send, retries included (default 200, at most 5000)
  --yes                       Do not ask before sending; <prompt> must then be the prompt's exact id or name
  --include-repository        Also replay calls the folder came with, which were not recorded on
                              this machine (they are left out otherwise, and costed as kept cases)
  --json                      Print the finished run as JSON
  --google-upstream <url>     Where Google requests go (default https://generativelanguage.googleapis.com/v1beta)
  --dir <path>, --openai-upstream <url>, --anthropic-upstream <url>   As for start

  Keys are read from the environment only: OPENAI_API_KEY, ANTHROPIC_API_KEY and
  GOOGLE_GENERATIVE_AI_API_KEY. Requests are billed to them.

  Exits 0 when the run finished and at least one answer came back (the lines under the chart say
  how many failed, and why), or when you answered no. Exits 1 when nothing was sent (a key is
  missing, the run is over the cap, no call can be replayed, or nobody answered the question),
  when every answer failed, or when the run was stopped or could not be saved. Exits 2 on a
  usage error.`,

  trust: `depthchart trust [--dir <path>] [--yes]
  Seals the folder's recordings that this machine did not seal as recorded on this machine, so that
  the estimate believes their token counts and replays include them. Depth Chart seals every call
  it records; an earlier version (0.2 and before) did not. Use it only for recordings this machine
  made, never for ones that came with a repository or an archive. It says how many it will seal and
  asks first, and refuses when git tracks them. Stop Depth Chart in the folder before running it.

  --yes                       Do not ask before sealing
  --dir <path>                As for start`,

  feedback: `depthchart feedback [--bug | --idea | --model] [--no-open]
  Prints the address of a new GitHub issue for Depth Chart and opens it in your browser. The form
  is filled in with the Depth Chart version and, for a bug, your OS's name and release and your
  Node version; nothing else. The command sends nothing itself. It opens GitHub's form in your
  browser, so GitHub sees what the address holds; nothing is posted until you submit it.

  --bug                       Report a bug (the default)
  --idea                      Ask for a feature
  --model                     Ask for a model or provider to be supported
  --no-open                   Print the address only`,
};

export const helpFor = (command: Command): string => SECTIONS[command];

export function fullHelp(): string {
  return [
    `depthchart: record the model calls your app makes, then replay them on other models

Usage:
  depthchart [start] [options]                 Record, and show the calls in your browser
  depthchart run [options] -- <command...>     Run a command and record its model calls
  depthchart demo [--dir <path>] [--port <n>] [--no-open]
                                               Try it with fake models: no key, nothing billed
  depthchart status [--dir <path>] [--json]    What is recorded, and whether Depth Chart is running
  depthchart groups [--dir <path>] [--json]    The prompts recorded
  depthchart calls <prompt> [options]          The calls of one prompt
  depthchart replay <prompt> --on <provider:model> [options]
                                               Replay a prompt on other models and compare
  depthchart trust [--dir <path>] [--yes]      Seal an earlier version's recordings as this machine's
  depthchart feedback [--bug | --idea | --model]
                                               Report a bug, or ask for a feature or a model
  depthchart --version                         Print the version
  depthchart <command> --help                  Help for one command`,
    ...Object.values(SECTIONS),
  ].join('\n\n');
}
