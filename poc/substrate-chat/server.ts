// Substrate chat: a web chat where each chat is an AI agent living in its own
// ax sandbox on the home cluster. Run: bun server.ts, open http://127.0.0.1:4747
//
// The whole flow:
//   1. Create chat  -> pick a harness (Claude Code or omp). `ax apply` a Task
//                      named chat-poc-<id> that just sleeps, `ax resume` it,
//                      poll `ax get task` until it runs, then run the setup in
//                      it: the `agents` command (step 7) and, for omp, bun and
//                      omp from npm when they are missing.
//   2. Send message -> the message is queued. Each chat runs one message at a
//                      time, in the order sent (pump()).
//   3. Run a turn   -> one `ax ssh <task> -- sh -c <script>` call. The script
//                      starts the harness headless inside the sandbox; it
//                      calls the model through the ax Gateway and runs its
//                      tools there. Its JSON lines come back on stdout and
//                      become chat events, pushed to the browser over
//                      Server-Sent Events (GET /api/events).
//   4. Memory       -> the agent's memory is the harness's session file inside
//                      the sandbox. The host keeps only the transcript it shows
//                      and a pointer to the last good session per chat. Every
//                      turn continues from that pointer as a fork, so a failed
//                      or stopped attempt never enters the agent's memory and a
//                      retry never repeats a turn in it.
//   5. Stop         -> kill the turn's process tree inside the sandbox.
//      Pause        -> `ax suspend task` (the substrate checkpoints the sandbox).
//      Continue     -> `ax resume task`.
//      Delete       -> `ax delete task`.
//   6. State        -> data/<chat id>.json, one file per chat; reloaded on start.
//   7. Subagents    -> an agent runs `agents start "<task>"` in its sandbox to
//                      get a child agent: another chat, with its own task and
//                      sandbox, listed under its parent, that the owner can
//                      also open and type into. The command writes a request
//                      file into /workspace/.agents/req and waits for the
//                      answer file in /workspace/.agents/res. The host keeps
//                      one long-lived `ax ssh` per live chat that streams those
//                      requests (`agents watch`), handles each one, and writes
//                      the answer back with another `ax ssh`. Who is asking is
//                      the chat whose sandbox the request came from, never
//                      what the request says. See "subagents" below.
//
// Each harness sends a placeholder. Its AX Gateway injects the model key
// outside the sandbox, only for the provider's HTTPS host.

import { ownerAccess } from "./auth";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";

const PORT = Number(process.env.PORT ?? 4747);
const CONTEXT = "admin@talos-default"; // every ax call names the cluster
const AX_SERVER = process.env.AX_SERVER?.trim() || "http://ax.syscd.space:18080"; // ax-system/ax VirtualService
const MODEL = process.env.MODEL ?? "claude-haiku-5-5";
const IMAGE =
	"ghcr.io/yurifrl/ax/claude-code:v0.4.0-rc.1@sha256:1f2297a7ead80607bacc20134f703da0283a7233a5dcff38daa228b849c121e3";
const DATA = process.env.CHAT_DATA ?? new URL("./data/", import.meta.url).pathname;
const access = process.env.CHAT_ORIGIN
	? ownerAccess(process.env.CHAT_ORIGIN, "/run/chat-auth/hash")
	: undefined;
// Memory limit of each sandbox. Only to test what happens when the cluster has
// no room: a size no worker can hold makes the substrate refuse the task.
const TASK_MEMORY = process.env.TASK_MEMORY ?? "2Gi";
const AUTO_RETRIES = 2; // only when the transport failed before any output
const START_TIMEOUT_MS = 5 * 60_000;

// ---------------------------------------------------------------- the model

type Part =
	| { type: "thinking" | "text"; text: string }
	| {
			type: "tool";
			id: string;
			name: string;
			input: string;
			output?: string;
			isError?: boolean;
	  };

type Message = {
	id: string;
	text: string;
	state: "queued" | "running" | "done" | "failed" | "stopped";
	attempts: number;
	activity?: string; // "thinking", "running Bash", ... while running
	error?: string;
	reply: Part[];
	sentAt: string;
	from?: string; // the chat that sent it; absent when the owner typed it
	requestId?: string; // the `agents` request that sent it
};

type Chat = {
	id: string;
	title: string;
	task: string;
	harness: string; // a key of HARNESSES, fixed when the chat is created
	workspace?: "agents";
	state:
		| "starting"
		| "ready"
		| "working"
		| "pausing"
		| "paused"
		| "failed"
		| "deleting";
	error?: string;
	session?: Session; // where the next turn continues
	parent?: string; // the chat whose agent started this one
	startedBy?: string; // the `agents start` request that made it
	messages: Message[];
	createdAt: string;
};

const chats = new Map<string, Chat>();

// --------------------------------------------------------------- storage

function save(chat: Chat) {
	writeFileSync(`${DATA}${chat.id}.json`, JSON.stringify(chat, null, 2));
}

function load() {
	mkdirSync(DATA, { recursive: true });
	for (const f of readdirSync(DATA).filter((f) => f.endsWith(".json"))) {
		const chat: Chat = JSON.parse(readFileSync(DATA + f, "utf8"));
		for (const m of chat.messages)
			if (m.state === "running") {
				m.state = "failed";
				m.error = "the server stopped during this turn";
				m.activity = undefined;
			}
		chats.set(chat.id, chat);
	}
}

// ---------------------------------------------------- events to the browser

const clients = new Set<ReadableStreamDefaultController<string>>();
const throttled = new Set<string>();

// kind: created, state, queued, thinking, text, tool_call, tool_result,
// done, error, stopped, deleted (and delta, throttled, for streamed text).
function emit(kind: string, chat: Chat, msg?: Message) {
	if (kind === "delta") {
		const key = msg?.id ?? chat.id;
		if (throttled.has(key)) return;
		throttled.add(key);
		setTimeout(() => {
			throttled.delete(key);
			send({ kind, chatId: chat.id, message: msg });
		}, 100);
		return;
	}
	if (chats.has(chat.id)) save(chat); // a deleted chat stays deleted
	send(
		msg
			? { kind, chatId: chat.id, chatState: chat.state, message: msg }
			: { kind, chatId: chat.id, chat },
	);
}

function send(data: object) {
	const line = `data: ${JSON.stringify(data)}\n\n`;
	for (const c of clients) {
		try {
			c.enqueue(line);
		} catch {
			clients.delete(c);
		}
	}
}

// ---------------------------------------------------------------- ax calls

// Require explicit direct endpoints before any AX operation, including recovery.
const router = process.env.ATENET_ROUTER_ADDR?.trim() ?? "ax-guest.syscd.space:18443";
if (!router || !/^[^\s/:]+:\d+$/.test(router)) {
	console.error("Set ATENET_ROUTER_ADDR to the direct AX guest endpoint (host:port).");
	process.exit(1);
}
const axEnv: Record<string, string | undefined> = { ...process.env, ATENET_ROUTER_ADDR: router };
for (const k of Object.keys(axEnv)) if (/proxy/i.test(k)) delete axEnv[k];

function spawnAx(args: string[], stdin?: string) {
	return Bun.spawn(
		[`${import.meta.dir}/ax-direct`, "--context", CONTEXT, "--server", AX_SERVER, ...args],
		{
			env: axEnv,
			stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
}

async function ax(args: string[], stdin?: string, tries = 5): Promise<string> {
	const p = spawnAx(args, stdin);
	const [out, err, code] = await Promise.all([
		new Response(p.stdout).text(),
		new Response(p.stderr).text(),
		p.exited,
	]);
	if (code === 0) return out;
	const transport = /error reading server preface|health check failed/;
	if (tries > 1 && transport.test(err)) {
		await Bun.sleep(2000 + Math.random() * 4000);
		return ax(args, stdin, tries - 1);
	}
	throw new Error(`ax ${args[0]} ${args[1]}: ${(err || out).trim()}`);
}

function taskManifest(chat: Chat) {
	const { keyEnv, gateway } = harnessOf(chat);
	// Inherit the workspace profile so AX can use its prepared snapshot.
	const source = chat.workspace
		? "workspace: { name: agents }"
		: `profile:
    image: "${IMAGE}"
    resources: { limits: { cpu: "1", memory: ${TASK_MEMORY} } }`;
	return `apiVersion: ax.io/v1alpha1
kind: Task
metadata: { name: ${chat.task}, atespace: default }
spec:
  ${source}
  commands: ["sleep", "infinity"]   # keeps the sandbox up between messages
  env:
    - name: ${keyEnv}
      value: placeholder
  gateway: { name: ${gateway} }
  debug: true                       # required by ax ssh
`;
}

// RUNNING, SUSPENDED, ... or null when the task does not exist.
async function taskState(name: string): Promise<string | null> {
	try {
		const yaml = await ax(["get", "task", name]);
		return /^\s*state:\s*(?:TASK_STATE_)?(\w+)/m.exec(yaml)?.[1] ?? "UNKNOWN";
	} catch (e) {
		if (String(e).includes("NotFound")) return null;
		throw e;
	}
}

const isLive = (s: string | null) => s === "RUNNING" || s === "WORKING";

// Create the task if missing, resume it if suspended, wait until it runs.
async function startTask(chat: Chat) {
	let state = await taskState(chat.task);
	if (state === null) {
		await ax(["apply", "-f", "-"], taskManifest(chat));
		state = await taskState(chat.task);
	}
	// resume waits at most 5 min ("deadline exceeded"): then keep polling.
	// Any other error, such as "no worker has room for the actor", fails now.
	if (!isLive(state))
		await ax(["resume", "task", chat.task]).catch((e) => {
			if (!/deadline/i.test(String(e))) throw e;
		});
	const deadline = Date.now() + START_TIMEOUT_MS;
	while (!isLive(state)) {
		if (!chats.has(chat.id)) throw new Error("the chat was deleted");
		if (state === "SUCCEEDED" || state === "FAILED")
			throw new Error(`task ${chat.task} ended: ${state}`);
		if (Date.now() > deadline)
			throw new Error(`task ${chat.task} not running after 5 min: ${state}`);
		await Bun.sleep(2000);
		state = await taskState(chat.task);
	}
}

// ------------------------------------------------------------ the harnesses
// Everything specific to an agent harness is in this section. A chat picks
// one when it is created. Each harness says:
//   setup    shell run as root in the sandbox before the chat's turns; it
//            installs what is missing and does nothing when it is there, so
//            an image with the harness baked in needs no code change here.
//   command  the shell command for one turn; the prompt arrives on stdin.
//            `resume` is the pointer saved after the last good turn.
//   onLine   one JSON line of its stdout -> changes to the turn; returns the
//            chat event to emit, if any.
// Stopping is the same for all of them (kill the turn's process tree, below).

type Session = { id: string; at?: string }; // where the next turn continues

type Turn = {
	msg: Message;
	blocks: Part[]; // content blocks of the model message being streamed
	sessionId?: string;
	lastReplyId?: string;
	lastStop?: { reason: string; error?: string }; // omp
	result?: { ok: boolean; text: string; next?: Session };
};

type Harness = {
	label: string;
	gateway: string;
	keyEnv: string;
	setup: string;
	command: (resume?: Session) => string;
	// biome-ignore lint/suspicious/noExplicitAny: harness JSON, read defensively
	onLine: (ev: any, turn: Turn) => string | undefined;
};

// omp is a JavaScript program built for bun; the image has no bun, so setup
// fetches it from npm (the Gateway allows npm).
const BUN_VERSION = "1.4.5";
const SETUP_BUN = `
command -v bun >/dev/null || {
  a=$(uname -m); [ "$a" = x86_64 ] && a=x64
  mkdir -p /opt/bun
  curl -fsSL https://registry.npmjs.org/@oven/bun-linux-$a/-/bun-linux-$a-${BUN_VERSION}.tgz | tar xz -C /opt/bun
  ln -sf /opt/bun/package/bin/bun /usr/local/bin/bun
}`;

const HARNESSES: Record<string, Harness> = {
	claude: {
		label: "Claude Code",
		gateway: "claude-code",
		keyEnv: "ANTHROPIC_API_KEY",
		setup: "", // in the image: /usr/local/bin/claude
		command: (resume) =>
			[
				"MAX_THINKING_TOKENS=4000 claude -p", // headless, one turn, then exit
				"--output-format stream-json --verbose --include-partial-messages",
				`--model ${MODEL}`,
				"--dangerously-skip-permissions", // the sandbox is the boundary
				"--bare", // no auto-memory, hooks or CLAUDE.md: the session is the memory
				SUBAGENT_PROMPT,
				// Continue at the last good reply, as a new session (fork): what a
				// failed or stopped attempt wrote stays out of the memory.
				resume
					? `--resume ${resume.id} --resume-session-at ${resume.at} --fork-session`
					: "",
			].join(" "),
		onLine: claudeLine,
	},
	omp: {
		label: "omp",
		gateway: "omp-openrouter",
		keyEnv: "OPENROUTER_API_KEY",
		setup: `${SETUP_BUN}
omp --version >/dev/null 2>&1 || {
  BUN_INSTALL=/opt/bun-global bun install -g --no-cache @oh-my-pi/pi-coding-agent@19.5.0 >/dev/null
  ln -sf /opt/bun-global/bin/omp /usr/local/bin/omp
}`,
		command: (resume) =>
			[
				"omp -p --mode json --model openrouter/anthropic/claude-haiku-5.5 --thinking medium",
				"--no-title --no-lsp --approval-mode yolo",
				SUBAGENT_PROMPT,
				// Sessions are files; every turn forks the last good session into a
				// new one, for the same reason Claude Code forks.
				"--session-dir /workspace/.home/sessions",
				resume ? `--fork ${resume.id}` : "",
			].join(" "),
		onLine: ompLine,
	},
};

function toolOutput(content: unknown): string {
	const out =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content.map((c) => c.text ?? `[${c.type}]`).join("\n")
				: "";
	return out.length > 20_000 ? `${out.slice(0, 20_000)}\n...` : out;
}

function findTool(msg: Message, id: string) {
	const part = msg.reply.find((p) => p.type === "tool" && p.id === id);
	return part?.type === "tool" ? part : undefined;
}

// Claude Code: --output-format stream-json with partial messages.
// biome-ignore lint/suspicious/noExplicitAny: harness JSON
function claudeLine(ev: any, turn: Turn): string | undefined {
	const msg = turn.msg;
	if (ev.type === "system" && ev.subtype === "init") {
		turn.sessionId = ev.session_id;
		return;
	}
	if (ev.type === "system" && ev.subtype === "status" && ev.status) {
		msg.activity = "thinking";
		return "thinking";
	}
	if (ev.type === "stream_event") {
		const e = ev.event;
		if (e.type === "message_start") turn.blocks = [];
		if (e.type === "content_block_start") {
			const b = e.content_block;
			let part: Part | undefined;
			if (b.type === "thinking") part = { type: "thinking", text: "" };
			if (b.type === "text") part = { type: "text", text: "" };
			if (b.type === "tool_use")
				part = { type: "tool", id: b.id, name: b.name, input: "" };
			if (!part) return;
			turn.blocks[e.index] = part;
			msg.reply.push(part);
			msg.activity = part.type === "tool" ? `calling ${part.name}` : part.type;
			return part.type === "tool" ? "tool_call" : part.type;
		}
		if (e.type === "content_block_delta") {
			const part = turn.blocks[e.index];
			const d = e.delta;
			if (part?.type === "tool" && d.type === "input_json_delta")
				part.input += d.partial_json;
			else if (part && part.type !== "tool")
				part.text += d.text ?? d.thinking ?? "";
			return "delta";
		}
		return;
	}
	if (ev.type === "assistant") {
		turn.lastReplyId = ev.uuid;
		for (const b of ev.message?.content ?? []) {
			const part = findTool(msg, b.id);
			if (part) {
				part.input = JSON.stringify(b.input, null, 2);
				msg.activity = `running ${part.name}`;
				return "tool_call";
			}
		}
		return;
	}
	if (ev.type === "user") {
		let kind: string | undefined;
		for (const b of ev.message?.content ?? []) {
			const part = b.type === "tool_result" && findTool(msg, b.tool_use_id);
			if (!part) continue;
			part.output = toolOutput(b.content);
			part.isError = b.is_error === true;
			msg.activity = "thinking";
			kind = "tool_result";
		}
		return kind;
	}
	if (ev.type === "result") {
		const ok =
			ev.subtype === "success" && !ev.is_error && Boolean(turn.lastReplyId);
		const id = ev.session_id ?? turn.sessionId;
		turn.result = {
			ok,
			text: ok ? "" : String(ev.result ?? ev.errors ?? ev.subtype),
			next: ok ? { id, at: turn.lastReplyId } : undefined,
		};
	}
}

// omp: --mode json, one event per line.
// biome-ignore lint/suspicious/noExplicitAny: harness JSON
function ompLine(ev: any, turn: Turn): string | undefined {
	const msg = turn.msg;
	if (ev.type === "session") {
		turn.sessionId = ev.id;
		return;
	}
	if (ev.type === "message_start" && ev.message?.role === "assistant") {
		turn.blocks = [];
		msg.activity = "thinking";
		return "thinking";
	}
	if (ev.type === "message_update") {
		const e = ev.assistantMessageEvent ?? {};
		const i = e.contentIndex;
		let part: Part | undefined;
		if (e.type === "thinking_start") part = { type: "thinking", text: "" };
		if (e.type === "text_start") part = { type: "text", text: "" };
		if (e.type === "toolcall_start")
			// the tool's id and name arrive only at toolcall_end
			part = {
				type: "tool",
				id: e.id ?? "",
				name: e.toolName ?? "tool",
				input: "",
			};
		if (part) {
			turn.blocks[i] = part;
			msg.reply.push(part);
			msg.activity = part.type === "tool" ? `calling ${part.name}` : part.type;
			return part.type === "tool" ? "tool_call" : part.type;
		}
		const cur = turn.blocks[i];
		if (e.type === "toolcall_end" && cur?.type === "tool") {
			cur.id = e.toolCall?.id ?? cur.id;
			cur.name = e.toolCall?.name ?? cur.name;
			cur.input = JSON.stringify(e.toolCall?.arguments ?? {}, null, 2);
			return "tool_call";
		}
		if (e.type?.endsWith("_delta") && cur) {
			if (cur.type === "tool") cur.input += e.delta ?? "";
			else cur.text += e.delta ?? "";
			return "delta";
		}
		return;
	}
	if (ev.type === "tool_execution_start") {
		msg.activity = `running ${ev.toolName}`;
		return "tool_call";
	}
	if (ev.type === "tool_execution_end") {
		const part = findTool(msg, ev.toolCallId);
		if (!part) return;
		part.output = toolOutput(ev.result?.content);
		part.isError = ev.isError === true;
		msg.activity = "thinking";
		return "tool_result";
	}
	if (ev.type === "message_end" && ev.message?.role === "assistant") {
		turn.lastStop = {
			reason: ev.message.stopReason,
			error: ev.message.errorMessage,
		};
		return;
	}
	if (ev.type === "agent_end") {
		const stop = turn.lastStop;
		const ok = stop?.reason === "stop" && Boolean(turn.sessionId);
		turn.result = {
			ok,
			text: ok ? "" : (stop?.error ?? `the agent stopped: ${stop?.reason}`),
			next: ok && turn.sessionId ? { id: turn.sessionId } : undefined,
		};
	}
}

// Chats saved before there was a choice ran Claude Code.
const harnessOf = (chat: Chat) =>
	HARNESSES[chat.harness] ?? (HARNESSES.claude as Harness);

// ------------------------------------------------- the turn, in the sandbox

// Shell functions every sandbox script shares. The running turn's shell
// writes its pid to /workspace/.turn.pid; stop_turn kills that process tree.
const SANDBOX_FUNCTIONS = `
PIDFILE=/workspace/.turn.pid
killtree() { for c in $(pgrep -P "$1"); do killtree "$c"; done; kill -TERM "$1" 2>/dev/null; }
stop_turn() {
  p=$(cat $PIDFILE 2>/dev/null) || return 0
  grep -q turn.pid /proc/$p/cmdline 2>/dev/null && killtree "$p"
  rm -f $PIDFILE
}`;

// Run a command as the agent's user. The harness runs as uid 1000, not root. After `ax suspend` and `ax resume`
// every file in /workspace belongs to uid 1000 (observed), and root in the
// sandbox has no CAP_DAC_OVERRIDE, so a root agent could no longer change the
// files it made before a pause. Its HOME (sessions, config) is in /workspace.
const AS_AGENT =
	"setpriv --reuid 1000 --regid 1000 --clear-groups env HOME=/workspace/.home PATH=/usr/local/bin:/usr/bin:/bin";

function workingDir(chat: Chat) {
	return chat.workspace === "agents" ? "/workspace/agents" : "/workspace";
}

function turnScript(chat: Chat, prompt: string) {
	const harness = harnessOf(chat);
	const resume = chat.session;
	const b64 = Buffer.from(prompt).toString("base64");
	return `${SANDBOX_FUNCTIONS}
stop_turn   # never two turns at once: end a leftover one first
echo $$ > $PIDFILE
cd ${workingDir(chat)} || exit 1
echo ${b64} | base64 -d > /tmp/prompt
${AS_AGENT} sh -c '${harness.command(resume).replaceAll("'", `'"'"'`)}' < /tmp/prompt
rc=$?
rm -f $PIDFILE
exit $rc`;
}

// The lines of a child process's stdout, as they arrive.
async function* lines(stream: ReadableStream<Uint8Array>) {
	let buffer = "";
	const decoder = new TextDecoder();
	for await (const chunk of stream) {
		buffer += decoder.decode(chunk, { stream: true });
		let nl = buffer.indexOf("\n");
		while (nl >= 0) {
			yield buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			nl = buffer.indexOf("\n");
		}
	}
}

type Running = { proc: ReturnType<typeof spawnAx>; stopped: boolean };
const running = new Map<string, Running>(); // chat id -> its turn
const busy = new Map<string, Promise<void>>(); // chat id -> pump in progress

// One attempt. Returns true when the transport failed before the agent
// produced any output, the only case pump() retries on its own.
async function attempt(chat: Chat, msg: Message): Promise<boolean> {
	const harness = harnessOf(chat);
	msg.state = "running";
	msg.attempts++;
	msg.reply = [];
	msg.error = undefined;
	msg.activity = "connecting";
	emit("state", chat, msg);

	const proc = spawnAx([
		"ssh",
		chat.task,
		"--",
		"sh",
		"-c",
		turnScript(chat, msg.text),
	]);
	const run: Running = { proc, stopped: false };
	running.set(chat.id, run);
	const turn: Turn = { msg, blocks: [] };
	const stderr = new Response(proc.stderr).text();
	let sawOutput = false;
	for await (const line of lines(proc.stdout)) {
		if (!line.startsWith("{")) continue;
		sawOutput = true;
		try {
			const kind = harness.onLine(JSON.parse(line), turn);
			if (kind) emit(kind, chat, msg);
		} catch (e) {
			console.warn("bad harness line", String(e));
		}
	}
	const code = await proc.exited;
	running.delete(chat.id);
	msg.activity = undefined;

	if (run.stopped) {
		msg.state = "stopped";
		emit("stopped", chat, msg);
		return false;
	}
	if (turn.result?.ok && turn.result.next) {
		chat.session = turn.result.next;
		msg.state = "done";
		emit("done", chat, msg);
		return false;
	}
	msg.error =
		turn.result?.text ||
		`connection ended (exit ${code}): ${(await stderr).trim().slice(-500)}`;
	if (!sawOutput) {
		msg.state = "queued"; // the agent produced nothing: safe to send again
		emit("error", chat, msg);
		return true;
	}
	msg.state = "failed";
	// The connection died mid-turn: the turn may still run in the sandbox.
	if (!turn.result) await stopRemote(chat).catch(() => {});
	emit("error", chat, msg);
	return false;
}

async function stopRemote(chat: Chat) {
	await ax([
		"ssh",
		chat.task,
		"--",
		"sh",
		"-c",
		`${SANDBOX_FUNCTIONS}\nstop_turn`,
	]);
}

// Run queued messages one at a time, oldest first.
function pump(chat: Chat) {
	if (chat.state !== "ready" || busy.has(chat.id)) return;
	const first = chat.messages.find((m) => m.state === "queued");
	if (!first) return;
	const work = (async () => {
		chat.state = "working";
		emit("state", chat);
		let msg: Message | undefined = first;
		try {
			while (msg && chat.state === "working") {
				const startAttempts = msg.attempts;
				while ((await attempt(chat, msg)) && chat.state === "working") {
					if (msg.attempts - startAttempts > AUTO_RETRIES) {
						msg.state = "failed";
						emit("error", chat, msg);
						break;
					}
					await Bun.sleep(2000);
				}
				msg = chat.messages.find((m) => m.state === "queued");
			}
		} catch (e) {
			if (msg) {
				msg.state = "failed";
				msg.error = String(e);
				msg.activity = undefined;
			}
		}
		if (chat.state === "working") chat.state = "ready";
		busy.delete(chat.id);
		if (chats.has(chat.id)) emit("state", chat);
	})();
	busy.set(chat.id, work);
}

async function stopTurn(chat: Chat) {
	const run = running.get(chat.id);
	if (!run) return;
	run.stopped = true;
	await stopRemote(chat).catch((e) => console.warn(String(e)));
	run.proc.kill();
	await run.proc.exited;
}

// ----------------------------------------------------------- chat actions

async function bringUp(chat: Chat) {
	chat.state = "starting";
	chat.error = undefined;
	emit("state", chat);
	try {
		const t0 = Date.now();
		await startTask(chat);
		const t1 = Date.now();
		const check = chat.workspace
			? `${AS_AGENT} git -C ${workingDir(chat)} rev-parse --verify HEAD`
			: "";
		const setup = `${SUBAGENT_SETUP}\n${harnessOf(chat).setup}\n${check}`;
		await ax(["ssh", chat.task, "--", "sh", "-ec", setup]);
		console.log(
			`${chat.task}: running after ${(t1 - t0) / 1000}s, setup ${(Date.now() - t1) / 1000}s`,
		);
		chat.state = "ready";
		emit("state", chat);
		pump(chat);
		watchRequests(chat);
	} catch (e) {
		chat.state = "failed";
		chat.error = String(e);
		emit("state", chat);
	}
}

function createChat(
	harness: string,
	title?: string,
	options?: Pick<Chat, "parent" | "startedBy" | "workspace">,
): Chat {
	const id = crypto.randomUUID().slice(0, 8);
	const chat: Chat = {
		id,
		title: title || `Chat ${id}`,
		task: `chat-poc-${id}`,
		harness,
		...options,
		state: "starting",
		messages: [],
		createdAt: new Date().toISOString(),
	};
	chats.set(id, chat);
	emit("created", chat);
	bringUp(chat);
	return chat;
}

function sendMessage(
	chat: Chat,
	text: string,
	from?: { chat: string; requestId: string },
): Message {
	const msg: Message = {
		id: crypto.randomUUID().slice(0, 8),
		text,
		state: "queued",
		attempts: 0,
		reply: [],
		sentAt: new Date().toISOString(),
		from: from?.chat,
		requestId: from?.requestId,
	};
	chat.messages.push(msg);
	emit("queued", chat, msg);
	pump(chat);
	return msg;
}

// A retried message moves to the end, so the transcript shows the real order.
function retry(chat: Chat, msg: Message) {
	if (msg.state !== "failed" && msg.state !== "stopped") return;
	chat.messages = chat.messages.filter((m) => m !== msg);
	chat.messages.push(msg);
	msg.state = "queued";
	msg.error = undefined;
	emit("queued", chat);
	pump(chat);
}

async function pause(chat: Chat) {
	if (chat.state === "paused" || chat.state === "deleting") return;
	chat.state = "pausing";
	emit("state", chat);
	unwatch(chat);
	await stopTurn(chat);
	await busy.get(chat.id);
	try {
		await ax(["suspend", "task", chat.task]);
		chat.state = "paused";
	} catch (e) {
		chat.state = "failed";
		chat.error = String(e);
	}
	emit("state", chat);
}

// Deleting a chat deletes the agents it started, first.
async function remove(chat: Chat) {
	for (const child of [...chats.values()].filter((c) => c.parent === chat.id))
		await remove(child);
	chat.state = "deleting";
	emit("state", chat);
	unwatch(chat);
	await stopTurn(chat);
	await busy.get(chat.id);
	await ax(["delete", "task", chat.task]).catch((e) => {
		if (!String(e).includes("NotFound")) throw e;
	});
	chats.delete(chat.id);
	rmSync(`${DATA}${chat.id}.json`, { force: true });
	send({ kind: "deleted", chatId: chat.id });
}

// --------------------------------------------------------------- subagents
// An agent starts another agent with the `agents` command in its sandbox.
// The child is an ordinary chat with `parent` set: own task, own sandbox,
// same queue for the owner's messages and the parent's. The pieces:
//   AGENTS_SCRIPT   the `agents` command, installed at /usr/local/bin/agents
//                   by SUBAGENT_SETUP; requests are files in /workspace/.agents
//   AGENTS_PROMPT   what the harness is told about it (appended to its system
//                   prompt by SUBAGENT_PROMPT in each harness's command)
//   watchRequests   one long-lived `ax ssh` per live chat streaming requests
//   onRequest       dedupe, run, and write the answer back into the sandbox
//   runRequest      start, send, status, wait, list, and the limits
// Requests carry an id made in the sandbox. A reconnecting watcher lists the
// unanswered ones again; `handled` keeps the host from running one twice, and
// after a server restart `startedBy` and `requestId` find what it had done.

const MAX_DEPTH = 3; // the owner's chat is level 1
const MAX_DESCENDANTS = 10; // agents below one top-level chat
const ANSWER_LIMIT = 20_000; // characters of an answer handed to the parent

const AGENTS_PROMPT = `# Other agents
You can start other agents with the \`agents\` shell command. Each agent runs in its own sandbox: a separate machine, so it cannot see your files and you cannot see its files; put what it needs in the message. It has the same tools you have and remembers earlier messages.
  agents start [--harness claude|omp] "<task>"   start an agent, give it the task, wait for its answer and print it (with the agent's id)
  agents send <id> "<message>"                   send an agent you started another message, wait for its answer
  agents status <id>                             its state and last answer, without waiting
  agents wait <id>                               wait until it has finished all its work, print its last answer
  agents list                                    the agents you started
Add --no-wait to start or send to return at once. A call can take several minutes: give the shell command a timeout of at least 10 minutes if your tool has one (for example 600000 ms). You can reach only the agents you started and the agents they started.`;

const AGENTS_SCRIPT = `#!/usr/bin/env python3
# agents: start and talk to other agents, each in its own sandbox.
# Installed by the substrate chat host. A request is a JSON file in
# /workspace/.agents/req; the host answers with a file in /workspace/.agents/res.
import base64, json, os, sys, time, uuid

SPOOL = "/workspace/.agents"
TIMEOUT = int(os.environ.get("AGENTS_TIMEOUT", "1200"))
USAGE = """usage:
  agents start [--harness claude|omp] [--no-wait] <task...>
  agents send <id> [--no-wait] <message...>
  agents status <id>
  agents wait <id>
  agents list"""

def write(path, data):
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + ".tmp")
    with open(tmp, "w") as f:
        json.dump(data, f)
    os.rename(tmp, path)

def request(req):
    req["id"] = str(uuid.uuid4())
    write(SPOOL + "/req/" + req["id"] + ".json", req)
    answer = SPOOL + "/res/" + req["id"] + ".json"
    deadline = time.time() + TIMEOUT
    while not os.path.exists(answer):
        if time.time() > deadline:
            print("agents: no answer from the host after %d s; it may still be working on it. Check with: agents list" % TIMEOUT, file=sys.stderr)
            return 2
        time.sleep(0.5)
    with open(answer) as f:
        res = json.load(f)
    print(res["text"], file=sys.stdout if res["ok"] else sys.stderr)
    return 0 if res["ok"] else 1

def watch():
    # For the host: print each unanswered request once, as one JSON line.
    # A watcher whose connection died keeps running in the sandbox, so a new
    # one ends the previous one first.
    pidfile = SPOOL + "/watch.pid"
    try:
        old = int(open(pidfile).read())
        if b"agents" in open("/proc/%d/cmdline" % old, "rb").read():
            os.kill(old, 15)
    except (OSError, ValueError):
        pass
    with open(pidfile, "w") as f:
        f.write(str(os.getpid()))
    seen = set()
    while True:
        for name in sorted(os.listdir(SPOOL + "/req")):
            if name.startswith(".") or not name.endswith(".json") or name in seen:
                continue
            seen.add(name)
            if not os.path.exists(SPOOL + "/res/" + name):
                with open(SPOOL + "/req/" + name) as f:
                    print(json.dumps(json.load(f)), flush=True)
        time.sleep(0.5)

def main(a):
    if not a or a[0] in ("-h", "--help", "help"):
        print(USAGE)
        return 0
    if a[0] == "watch":
        return watch()
    if a[0] == "respond":  # for the host: respond <id> <base64 json>
        return write(SPOOL + "/res/" + a[1] + ".json", json.loads(base64.b64decode(a[2])))
    op, a = a[0], a[1:]
    wait = "--no-wait" not in a
    a = [x for x in a if x != "--no-wait"]
    if op == "start":
        harness = None
        if a[:1] == ["--harness"] and len(a) > 1:
            harness, a = a[1], a[2:]
        if a:
            return request({"op": "start", "harness": harness, "text": " ".join(a), "wait": wait})
    elif op == "send" and len(a) >= 2:
        return request({"op": "send", "to": a[0], "text": " ".join(a[1:]), "wait": wait})
    elif op in ("status", "wait") and len(a) == 1:
        return request({"op": op, "to": a[0]})
    elif op == "list" and not a:
        return request({"op": "list"})
    print(USAGE, file=sys.stderr)
    return 64

sys.exit(main(sys.argv[1:]))
`;

// Run as root on every bring-up (the script may have changed). The spool is
// made by the agent's user, who must write requests before and after a pause.
const SUBAGENT_SETUP = `
echo ${Buffer.from(AGENTS_SCRIPT).toString("base64")} | base64 -d > /usr/local/bin/agents
chmod 755 /usr/local/bin/agents
mkdir -p /usr/local/share
echo ${Buffer.from(AGENTS_PROMPT).toString("base64")} | base64 -d > /usr/local/share/agents.md
mkdir -p /workspace/.home && chown 1000:1000 /workspace/.home
${AS_AGENT} mkdir -p /workspace/.agents/req /workspace/.agents/res`;

// Both harnesses accept this flag; the text is read in the sandbox.
const SUBAGENT_PROMPT = `--append-system-prompt "$(cat /usr/local/share/agents.md)"`;

type AgentRequest = {
	id: string;
	op: string;
	to?: string;
	text?: string;
	harness?: string | null;
	wait?: boolean;
};

const watching = new Set<string>(); // chat ids with a watcher loop
const watchers = new Map<string, ReturnType<typeof spawnAx>>(); // its ax ssh
const handled = new Set<string>(); // request ids being or already handled

const isUp = (chat: Chat) =>
	chats.has(chat.id) && (chat.state === "ready" || chat.state === "working");

async function watchRequests(chat: Chat) {
	if (watching.has(chat.id)) return;
	watching.add(chat.id);
	while (isUp(chat)) {
		const proc = spawnAx([
			"ssh",
			chat.task,
			"--",
			"sh",
			"-c",
			`${AS_AGENT} agents watch`,
		]);
		watchers.set(chat.id, proc);
		for await (const line of lines(proc.stdout)) {
			try {
				if (line.startsWith("{")) onRequest(chat, JSON.parse(line));
			} catch (e) {
				console.warn(`${chat.task}: bad request line: ${e}`);
			}
		}
		await proc.exited;
		watchers.delete(chat.id);
		if (isUp(chat)) await Bun.sleep(2000); // the connection dropped: again
	}
	watching.delete(chat.id);
}

function unwatch(chat: Chat) {
	watchers.get(chat.id)?.kill();
}

async function onRequest(chat: Chat, req: AgentRequest) {
	// The id goes into a shell command below: accept only a UUID.
	if (!/^[0-9a-f-]{36}$/.test(String(req.id))) return;
	if (handled.has(req.id)) {
		console.log(`${chat.task}: request ${req.id} again, already handled`);
		return;
	}
	handled.add(req.id);
	console.log(`${chat.task}: agents ${req.op} (${req.id})`);
	let res: { ok: boolean; text: string };
	try {
		res = { ok: true, text: await runRequest(chat, req) };
	} catch (e) {
		res = { ok: false, text: e instanceof Error ? e.message : String(e) };
	}
	const b64 = Buffer.from(JSON.stringify(res)).toString("base64");
	try {
		await ax([
			"ssh",
			chat.task,
			"--",
			"sh",
			"-c",
			`${AS_AGENT} agents respond ${req.id} ${b64}`,
		]);
	} catch (e) {
		handled.delete(req.id); // the next watcher lists it again
		console.warn(`${chat.task}: could not answer ${req.id}: ${e}`);
	}
}

const parentOf = (chat: Chat) =>
	chat.parent ? chats.get(chat.parent) : undefined;

function ancestors(chat: Chat): Chat[] {
	const up: Chat[] = [];
	for (let p = parentOf(chat); p; p = parentOf(p)) up.push(p);
	return up;
}

const descendants = (chat: Chat) =>
	[...chats.values()].filter((c) => ancestors(c).includes(chat));

async function until(done: () => boolean) {
	while (!done()) await Bun.sleep(1000);
}

function answerText(msg: Message) {
	const text = msg.reply
		.flatMap((p) => (p.type === "text" ? [p.text] : []))
		.join("\n")
		.trim();
	return text.length > ANSWER_LIMIT
		? `${text.slice(0, ANSWER_LIMIT)}\n...`
		: text || "(no text)";
}

function describe(chat: Chat) {
	const queued = chat.messages.filter((m) => m.state === "queued").length;
	const last = chat.messages.findLast((m) => m.state === "done");
	return `agent ${chat.id} (${harnessOf(chat).label}) is ${chat.state}${
		queued ? `, ${queued} message(s) queued` : ""
	}.${last ? `\nIts last answer:\n${answerText(last)}` : ""}`;
}

// Wait for the child's answer to one message.
async function answerOf(chat: Chat, msg: Message): Promise<string> {
	const final = ["done", "failed", "stopped"];
	await until(
		() =>
			!chats.has(chat.id) ||
			final.includes(msg.state) ||
			(chat.state !== "ready" && chat.state !== "working"),
	);
	if (!chats.has(chat.id)) throw new Error(`agent ${chat.id} was deleted`);
	if (msg.state === "done")
		return `agent ${chat.id} answered:\n${answerText(msg)}`;
	if (msg.state === "failed")
		throw new Error(`agent ${chat.id} failed: ${msg.error}`);
	if (msg.state === "stopped")
		throw new Error(`the owner stopped agent ${chat.id}'s turn`);
	throw new Error(
		`agent ${chat.id} is ${chat.state}; the message waits in its queue. ${chat.error ?? ""}`,
	);
}

async function startAgent(parent: Chat, req: AgentRequest): Promise<string> {
	const text = req.text?.trim();
	if (!text) throw new Error("agents start: the task is empty");
	const harness = req.harness || parent.harness;
	if (!HARNESSES[harness])
		throw new Error(
			`agents start: no harness "${harness}"; use one of: ${Object.keys(HARNESSES).join(", ")}`,
		);
	// Asked again after a reconnect or a server restart: the child exists.
	let child = [...chats.values()].find((c) => c.startedBy === req.id);
	if (!child) {
		const level = ancestors(parent).length + 1;
		if (level >= MAX_DEPTH)
			throw new Error(
				`refused: agents nest at most ${MAX_DEPTH} levels deep and you are at level ${level}. Do this work yourself.`,
			);
		const top = ancestors(parent).at(-1) ?? parent;
		const count = descendants(top).length;
		if (count >= MAX_DESCENDANTS)
			throw new Error(
				`refused: one conversation may have at most ${MAX_DESCENDANTS} agents and this one has ${count}. Reuse one with "agents send".`,
			);
		child = createChat(harness, text.slice(0, 60), {
			workspace: parent.workspace,
			parent: parent.id,
			startedBy: req.id,
		});
	}
	const started = child;
	await until(() => started.state !== "starting");
	if (started.state === "failed") {
		const why = started.error ?? "unknown error";
		await remove(started); // leave no half-made chat or task behind
		throw new Error(`could not start an agent: ${why}`);
	}
	const msg =
		started.messages.find((m) => m.requestId === req.id) ??
		sendMessage(started, text, { chat: parent.id, requestId: req.id });
	if (req.wait === false)
		return `started agent ${started.id} (${harnessOf(started).label})`;
	return answerOf(started, msg);
}

async function runRequest(chat: Chat, req: AgentRequest): Promise<string> {
	if (req.op === "start") return startAgent(chat, req);
	if (req.op === "list") {
		const mine = descendants(chat);
		return mine.length
			? mine
					.map(
						(c) =>
							`${c.id}  ${harnessOf(c).label}  ${c.state}  ${c.title}${c.parent === chat.id ? "" : `  (started by ${c.parent})`}`,
					)
					.join("\n")
			: "You have not started any agents.";
	}
	// Only the agents this chat started, and theirs. Messaging a parent could
	// deadlock (the parent waits for the child that waits for the parent), and
	// other conversations are out of reach.
	const target = req.to ? chats.get(req.to) : undefined;
	if (!target || !ancestors(target).includes(chat))
		throw new Error(
			`refused: "${req.to}" is not an agent you started. You can reach only the agents you started and theirs; see "agents list".`,
		);
	if (req.op === "status") return describe(target);
	if (req.op === "wait") {
		await until(
			() =>
				!chats.has(target.id) ||
				(!busy.has(target.id) &&
					target.state !== "starting" &&
					(target.state !== "ready" ||
						!target.messages.some((m) => m.state === "queued"))),
		);
		return describe(target);
	}
	if (req.op === "send") {
		const text = req.text?.trim();
		if (!text) throw new Error("agents send: the message is empty");
		const msg =
			target.messages.find((m) => m.requestId === req.id) ??
			sendMessage(target, text, { chat: chat.id, requestId: req.id });
		if (req.wait === false) return `sent to agent ${target.id}`;
		return answerOf(target, msg);
	}
	throw new Error(`agents: unknown command "${req.op}"`);
}

// --------------------------------------------------------------- HTTP

const json = (data: unknown, status = 200) => Response.json(data, { status });

async function route(req: Request): Promise<Response> {
	const url = new URL(req.url);
	const [, api, , id, sub, mid, action] = url.pathname.split("/");
	// /api/chats/:id/:sub/:mid/:action
	if (url.pathname === "/")
		return new Response(Bun.file(`${import.meta.dir}/index.html`));
	if (api !== "api") return json({ error: "not found" }, 404);

	if (url.pathname === "/api/events") {
		let me: ReadableStreamDefaultController<string>;
		return new Response(
			new ReadableStream<string>({
				start(c) {
					me = c;
					clients.add(c);
					c.enqueue(
						`data: ${JSON.stringify({ kind: "snapshot", chats: [...chats.values()] })}\n\n`,
					);
				},
				cancel() {
					clients.delete(me);
				},
			}),
			{
				headers: {
					"content-type": "text/event-stream",
					"cache-control": "no-cache",
				},
			},
		);
	}
	if (url.pathname === "/api/harnesses")
		return json(
			Object.entries(HARNESSES).map(([id, h]) => ({ id, label: h.label })),
		);
	if (url.pathname === "/api/chats" && req.method === "GET")
		return json([...chats.values()]);
	if (url.pathname === "/api/chats" && req.method === "POST") {
		const body = await req.json().catch(() => ({}));
		const harness = body.harness ?? "claude";
		if (!HARNESSES[harness]) return json({ error: "unknown harness" }, 400);
		if (body.workspace != null && body.workspace !== "agents")
			return json({ error: "unknown workspace" }, 400);
		return json(createChat(harness, body.title, { workspace: body.workspace ?? undefined }), 201);
	}

	const chat = id ? chats.get(id) : undefined;
	if (!chat) return json({ error: "no such chat" }, 404);
	if (req.method === "DELETE" && !sub) {
		await remove(chat);
		return json({ deleted: chat.id });
	}
	if (req.method !== "POST") return json({ error: "method" }, 405);

	if (sub === "messages" && !mid) {
		const { text } = await req.json();
		if (typeof text !== "string" || !text.trim())
			return json({ error: "text is required" }, 400);
		return json(sendMessage(chat, text), 201);
	}
	if (sub === "messages" && action === "retry") {
		const msg = chat.messages.find((m) => m.id === mid);
		if (!msg) return json({ error: "no such message" }, 404);
		retry(chat, msg);
		return json(msg);
	}
	if (sub === "stop") {
		await stopTurn(chat);
		return json({ stopped: true });
	}
	if (sub === "pause") {
		await pause(chat);
		return json(chat);
	}
	if (sub === "continue") {
		if (chat.state === "paused" || chat.state === "failed") await bringUp(chat);
		return json(chat);
	}
	return json({ error: "not found" }, 404);
}

load();
// Refuse to start when the substrate is unreachable: say so, do not go around.
try {
	await ax(["get", "tasks"]);
} catch (e) {
	console.error(`The ax substrate on ${CONTEXT} is not reachable:\n${e}`);
	process.exit(1);
}
Bun.serve({
	hostname: access ? "0.0.0.0" : "127.0.0.1",
	port: PORT,
	idleTimeout: 0, // Server-Sent Events stay open
	async fetch(req) {
		if (!access) return route(req).catch((e) => json({ error: String(e) }, 500));
		if (new URL(req.url).pathname === "/healthz") return new Response("ok");
		const res = await access(req) ?? await route(req);
		res.headers.set("Cache-Control", "no-store");
		res.headers.set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
		res.headers.set("X-Content-Type-Options", "nosniff");
		return res;
	},
});
console.log(`substrate chat on http://127.0.0.1:${PORT} (${chats.size} chats)`);
// Leave failed chats for explicit Continue so restarts don't create unwanted tasks.
for (const chat of chats.values()) {
	if (chat.state === "deleting")
		remove(chat).catch((e) => console.warn(String(e)));
	else if (chat.state !== "paused" && chat.state !== "failed") bringUp(chat);
}
