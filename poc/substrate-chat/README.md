# Substrate chat (proof of concept)

A web chat where every chat is an AI agent running inside its own sandbox on
the ax substrate of the home cluster. The agent harness, chosen per chat when
it is created (Claude Code or omp), runs headless in the sandbox, calls the
model and runs its tools (shell, file edits) there. A chat can be stopped
mid-turn, paused (the sandbox is suspended and checkpointed) and continued
later, also after the server restarts. An agent can start other agents, each
in its own sandbox; they show up as chats under it, and you can open and type
into them.

Source files: `server.ts` (the whole host side, no npm dependencies),
`index.html` (the whole page, no framework) and this README. State is kept in
`data/` (git-ignored), one JSON file per chat.

## Repository workspace

For the **yurifrl/agents** option, register the AX workspace once from the repo root:

```sh
ax --context admin@talos-default --server http://ax.syscd.space:18080 apply -f poc/substrate-chat/workspace.yaml
ax --context admin@talos-default --server http://ax.syscd.space:18080 apply -f poc/substrate-chat/omp-gateway.yaml
```

Wait for the workspace to be Ready. Each chat and child agent gets its own
checkout of GitHub main in `/workspace/agents`. AX checks out a detached HEAD.
Local edits and submodule contents are excluded. Choose Empty workspace for
the original `/workspace` behavior. Failed chats require an explicit Continue.

## Run

Needs Bun, Go 1.27, kubectl, the kube context
`admin@talos-default` (the cluster with the substrate and the `claude-code`
Gateway), and a route to its `ax-system/ax` VirtualService. API calls use
`AX_SERVER` (default `http://ax.syscd.space:18080`). The task builds a local
`ax-direct` client from checksum-pinned AX rc.3. Guest commands use mTLS at
`ATENET_ROUTER_ADDR` (default `ax-guest.syscd.space:18443`). The gateway passes
TLS intact to the router. AX verifies the internal service identity and obtains
its short-lived client certificate through the configured Kubernetes context.

From the repo root:

```sh
task run-poc
open http://127.0.0.1:4747
```

Or from this folder:

```sh
bun build-ax.ts
bun server.ts
open http://127.0.0.1:4747
```

`PORT` (default `4747`) and Claude Code’s `MODEL` (default `claude-haiku-5-5`) can be
overridden. If the substrate cannot be reached the server prints why and
exits. `TASK_MEMORY` (default `2Gi`) sets each sandbox's memory limit; it
exists to test what happens when the cluster has no room (`TASK_MEMORY=64Gi`).

To try subagents by hand, create a Claude Code chat and type:

> Start an agent to write /workspace/poem.txt with a two-line poem, wait for
> it, then tell me what it answered.

## How it works

Read the comment at the top of `server.ts`. In short:

- One chat is one ax Task named `chat-poc-<id>`, running `sleep infinity` in
  the image `ghcr.io/yurifrl/ax/claude-code:v0.4.0-rc.1` with `debug: true`
  (for `ax ssh`). Claude Code uses the `claude-code` gateway for Anthropic.
  omp uses `omp-openrouter` for OpenRouter. AX injects the bearer token only
  on HTTPS requests to `openrouter.ai`. The Talos chart syncs it from
  `Kubernetes/ax-openrouter/OPENROUTER_API_KEY` in 1Password. Both harnesses
  receive placeholders. AX snapshots gateway rules at task creation, so use
  a new omp chat after changing gateways.
- One message is one `ax ssh <task> -- sh -c <script>` call. The script runs
  the chat's harness headless in `/workspace`, as uid 1000 with
  `HOME=/workspace/.home` (see "Why uid 1000" below); its JSON lines become
  chat events (thinking, text, tool_call, tool_result, done, error), sent to
  the page over Server-Sent Events (`GET /api/events`).
- The agent's memory is the harness's session file in the sandbox, under
  `/workspace/.home`. The host stores the transcript it shows and a pointer to
  the last good session. Each turn continues from that pointer as a new
  session (a fork), so a failed or stopped attempt never enters the agent's
  memory, and a retry does not repeat a turn in it.
- The harnesses are a table in one marked section of `server.ts` ("the
  harnesses"): per harness a label, an install script, the turn command and
  the parser of its output. Subagents are another marked section
  ("subagents").

## Harnesses

|                     | Claude Code                                                                                                                                                            | omp (oh-my-pi)                                                                                                                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source              | in the image, `/usr/local/bin/claude` 2.1.336                                                                                                                          | npm `@oh-my-pi/pi-coding-agent@19.5.0`, on bun 1.4.5 from npm (`@oven/bun-linux-x64`)                                                                                                                   |
| Setup on a new chat | 2 to 6 s (the `agents` command only)                                                                                                                                   | 20 to 38 s (bun and omp from npm); 2 s when already there                                                                                                                                               |
| Turn command        | `claude -p --output-format stream-json --verbose --include-partial-messages --model claude-haiku-5-5 --dangerously-skip-permissions --bare --append-system-prompt ...` | `omp -p --mode json --model openrouter/anthropic/claude-haiku-5.5 --thinking medium --no-title --no-lsp --approval-mode yolo --append-system-prompt ... --session-dir /workspace/.home/sessions` (prompt on stdin) |
| Continue a turn     | `--resume <session> --resume-session-at <last reply> --fork-session`                                                                                                   | `--fork <last session>`                                                                                                                                                                                 |
| Thinking text       | not streamed (blocks arrive empty)                                                                                                                                     | streamed when the model thinks                                                                                                                                                                          |

Setup runs (as root) every time a chat is brought up. It installs the
`agents` command, and for omp does nothing when `bun` and `omp` already run,
so an image with them installed needs no code change. It installs into `/opt`
and `/usr/local`, which survive a pause. Stop is the same for both: kill the
turn's process tree.

pi (`@earendil-works/pi-coding-agent`) was tried and worked, and was then
dropped: it does not speak MCP, and both remaining harnesses do.

### Why uid 1000

Observed on this cluster: after `ax suspend task` and `ax resume task`, every
file and directory in `/workspace` belongs to uid 1000 (it was root's before),
and root in the sandbox has no `CAP_DAC_OVERRIDE` (CapEff `0x200004e1`). A
harness running as root can then no longer write a file it made before the
pause, nor create a file in a directory it made (`Permission denied`; omp
could not save its sessions). The workspace's own `.ax` folder is uid 1000
from the start, so the harnesses, the `agents` command and its spool all run
as uid 1000 (`setpriv`), and the home is `/workspace/.home`. This is a
substrate behaviour to raise with whoever owns ax; the POC does not change the
cluster.

## Subagents

An agent runs the `agents` shell command, which setup installs in every
sandbox (a Python script, `/usr/local/bin/agents`):

```
agents start [--harness claude|omp] [--no-wait] "<task>"   start an agent, wait for its answer
agents send <id> [--no-wait] "<message>"                   message an agent you started, wait for its answer
agents status <id>                                         its state and last answer
agents wait <id>                                           wait until it has finished all its work
agents list                                                the agents you started
```

The harness learns about it from a short text appended to its system prompt
(`--append-system-prompt`, `AGENTS_PROMPT` in `server.ts`).

- The sandbox cannot reach the Mac, so the request goes through `ax ssh`. The
  command writes a request file into `/workspace/.agents/req` and waits for
  the answer file in `/workspace/.agents/res` (20 min timeout, then a clear
  message). The host keeps one long-lived `ax ssh` per live chat running
  `agents watch`, which prints each unanswered request once. The host handles
  it and writes the answer with another `ax ssh` (`agents respond`).
- Each request has an id made in the sandbox. A reconnecting watcher lists the
  unanswered ones again; the host remembers the ids it is handling and skips
  repeats. After a server restart, a repeated `start` finds the child it made
  (`startedBy`) and a repeated `send` finds its message (`requestId`), so
  nothing is started or sent twice.
- Who is asking is the chat whose sandbox the request came from, never what
  the request says.
- A child is an ordinary chat with `parent` set: its own task and sandbox,
  listed under its parent, with Stop, Pause, Continue and Delete. Messages
  from you and from the parent go through its one queue in arrival order;
  each message shows who sent it ("you" or "from the agent in ...").
- Limits, enforced by the host: 3 levels (your chat is level 1), 10 agents
  below one top-level chat, and an agent reaches only the agents it started
  and theirs. A refused request returns a sentence saying why.
- When the cluster has no room, `agents start` fails with the substrate's
  error ("no worker has room for the actor"); the half-made chat and its task
  are deleted, so the chat shows up in the list only while it is trying.
- Deleting a chat deletes the agents it started (the page asks once).
  Pausing a parent does not pause its children, and a child keeps working
  while its parent is paused; a parent's call to a paused child returns at
  once saying the child is paused and the message waits in its queue.
- A request's round trip is 3 to 6 s (the answer is written with a new
  `ax ssh`). Starting a Claude Code child adds 30 to 45 s (task start 10 to
  25 s plus setup), an omp child about 20 s more for its npm install.

The same host-side handlers (`runRequest` in `server.ts`) could later be
offered to the sandbox as an MCP server instead of the shell command.

## HTTP

| Method and path                           | What it does                                      |
| ----------------------------------------- | ------------------------------------------------- |
| `GET /api/events`                         | Server-Sent Events: a snapshot, then every change |
| `GET /api/chats`                          | All chats with their transcripts and parents      |
| `GET /api/harnesses`                      | The harnesses a chat can use                      |
| `POST /api/chats` `{harness, title?, workspace?}` | Set `workspace` to `"agents"` for the repo |
| `POST /api/chats/:id/messages` `{text}`   | Queue a message                                   |
| `POST /api/chats/:id/messages/:mid/retry` | Queue a failed or stopped message again           |
| `POST /api/chats/:id/stop`                | Stop the running turn                             |
| `POST /api/chats/:id/pause`               | Stop the turn and suspend the task                |
| `POST /api/chats/:id/continue`            | Resume the task (paused or failed chat)           |
| `DELETE /api/chats/:id`                   | Delete the chat, the agents it started, the tasks |

## Behaviour

- Order: one message at a time per chat, in the order sent; the rest wait as
  `queued`. A retried message moves to the end of the transcript, so the
  transcript always shows the order the agent saw.
- Retry: a message is `queued`, `running`, `done`, `failed` or `stopped`.
  The server retries on its own (twice, 2 s apart) only when the `ax ssh`
  connection failed before the agent wrote anything; the message stays
  `queued` meanwhile. Otherwise it ends `failed` and the page offers Retry.
- Limit of retry: memory is never duplicated (the fork above), but tool side
  effects are not undone. When the connection dies mid-turn the server kills
  the turn's processes in the sandbox (a new `ax ssh` call), and every turn
  kills a leftover one before it starts, but whatever the dead attempt already
  did (a file written, a command run) stays, and a retry may do it again.
- Stop kills the turn's process tree inside the sandbox; the agent forgets the
  stopped turn, its files stay. Queued messages after it still run.
- Pause stops a running turn, then `ax suspend task`. Continue runs
  `ax resume task` and waits until the task runs. Chats and transcripts are
  reloaded when the server starts; chats that were not paused are brought
  back up (their tasks resumed if needed). A turn that was running when the
  server stopped is marked `failed`.

## Verified (on this machine against the home cluster)

All driven through the HTTP and SSE endpoints with curl.

Subagents (2026-12-14), never more than 3 sandboxes at once:

1. A Claude Code chat asked to start an agent for `/workspace/poem.txt`: a
   child chat appeared under it with its own task, the poem is in the child's
   sandbox and not the parent's, and the parent quoted the child's answer
   (50 s in all).
2. While the child ran a 40 s turn sent by the parent, a message typed by the
   owner waited as `queued` behind it and was answered after it; the
   transcript marks the parent's messages and the owner's.
3. The parent's second message to the child ("the second line of the poem
   you wrote earlier, from memory") was answered from memory, no tool used.
4. An omp parent started a Claude Code child, which started an omp grandchild;
   each wrote its file in its own sandbox.
5. A level-3 agent's `agents start` was refused ("agents nest at most 3 levels
   deep"); `send` to a parent and to a chat in another conversation were
   refused ("not an agent you started"); with `TASK_MEMORY=64Gi` a start
   returned the substrate's "no worker has room for the actor" to the agent,
   and no chat or task was left.
6. Killing the parent's watcher connection while the host was handling its
   request: the new watcher listed it again, the host logged "already
   handled", the child got the message once, and the parent got its answer.
7. Child paused, server restarted (tree listed), Continue (15 s): the child
   recalled its poem, and the parent's next message made it append a line to
   the file it wrote before the pause.
8. Deleting the parent deleted the child and both tasks (6 s).

Harnesses (2026-12-11; pi was in the table then): a tool turn, a dependent
second message, Stop during `sleep 60` (1.6 to 2.1 s), a killed connection
then Retry without a doubled memory, and Pause, server restart, Continue and
recall all passed for Claude Code and omp (and pi). Earlier, with Claude Code
only: two chats with separate files, three messages run in order, automatic
retry when the connection fails before any output, and Delete.

## Not verified, known rough edges

- The model in tests was `claude-haiku-5-5`; others were not tried.
- The limit of 10 agents per conversation was not exercised (it needs 10
  sandboxes; the cluster held 3).
- A parent whose turn is waiting on a child while the server restarts: its
  turn is marked `failed` (as any running turn), although the agent in the
  sandbox may still finish it; its request is answered after the restart.
- Claude Code does not stream its thinking text (the blocks arrive empty);
  omp does when the model thinks.
- Killed turns leave zombie processes in the sandbox (`claude`, `bun`, and
  omp leaves `omp daemon` zombies after every turn); the sandbox's init does
  not reap them. A watcher whose `ax ssh` died keeps running in the sandbox
  until the next watcher ends it. Harmless, not cleaned further.
- After a Stop, omp's process took a few seconds to exit after the signal.
- The cluster ran at most three sandboxes of this size at once here
  ("no worker has room for the actor"); a failed resume leaves the task
  `Crashed`, and Continue later resumed it.
- Whether `ax suspend` writes a checkpoint to storage or only pauses the
  sandbox in place could not be seen from outside; files and session survived
  minutes of suspension and server restarts. Longer pauses, a node restart and
  moving to another node were not tried.
- The page was looked at in screenshots only; no browser tests.
