// The hourly job around the agent in agent.yaml: open a door for its report,
// wake its sandbox, post what comes back to Discord, put it back to sleep.

type Finding = { status: "new" | "ongoing" | "fixed"; severity: "high" | "medium" | "low"; name: string; problem: string; cause: string };
export type Report = { summary: string; findings: Finding[] };

const GROUPS = { new: "New", ongoing: "Still broken", fixed: "Fixed" };
const STATUSES = Object.keys(GROUPS) as Finding["status"][];
const EMOJI = { high: "🔴", medium: "🟠", low: "⚪" };
const RED = 0xed4245, AMBER = 0xfaa61a, GREEN = 0x57f287;

const hasExactly = (value: unknown, keys: string[]): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)
	&& Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));

// report.schema.json again, because the sandbox is not trusted to have obeyed
// it. Returns what is wrong, or nothing.
export function validate(report: unknown): string | undefined {
	if (!hasExactly(report, ["summary", "findings"]) || typeof report.summary !== "string" || !Array.isArray(report.findings))
		return "want exactly a summary string and a findings list";
	for (const [i, f] of report.findings.entries()) {
		const ok = hasExactly(f, ["status", "severity", "name", "problem", "cause"])
			&& STATUSES.includes(f.status as any) && Object.keys(EMOJI).includes(f.severity as any)
			&& [f.name, f.problem, f.cause].every((v) => typeof v === "string");
		if (!ok) return `finding ${i} does not match the schema`;
	}
}

// The agent quotes logs that anyone may have written: keep each text on one
// line, unable to open a code span that swallows the rest of the message, and
// unable to hide an address behind a [link](like this).
const flat = (text: string) => text.replace(/`/g, "").replace(/\s+/g, " ").replace(/\]\(/g, "] (").trim();

function line(f: Finding) {
	if (f.status === "fixed") return `✅ \`${flat(f.name)}\``;
	const what = `${EMOJI[f.severity]} \`${flat(f.name)}\` ${flat(f.problem)}`;
	return f.status === "new" ? `${what}\n${flat(f.cause)}` : what;
}

// A report as one Discord embed.
export function render({ summary, findings }: Report) {
	const ordered = STATUSES.flatMap((status) => findings.filter((f) => f.status === status));
	const count = (status: string) => ordered.filter((f) => f.status === status).length;
	const title = STATUSES.filter(count).map((s) => `${count(s)} ${s}`).join(", ") || "All good";
	const broken = findings.filter((f) => f.status !== "fixed");
	const color = broken.some((f) => f.severity === "high") ? RED : broken.length ? AMBER : GREEN;
	// Discord refuses over 4096 characters: drop whole findings from the end.
	let description = "";
	for (let kept = ordered.length; kept >= 0; kept--) {
		const parts = [flat(summary).slice(0, 1000)];
		for (const status of STATUSES) {
			const group = ordered.slice(0, kept).filter((f) => f.status === status);
			if (group.length) parts.push(`**${GROUPS[status]}**\n${group.map(line).join("\n")}`);
		}
		if (kept < ordered.length) parts.push(`…and ${ordered.length - kept} more`);
		description = parts.join("\n\n");
		if (description.length <= 4096) break;
	}
	return { title, color, description };
}

async function post(webhook: string | undefined, embed: object) {
	// No mentions: a log line that says @everyone must not ping everyone.
	const body = JSON.stringify({ username: "cluster-watch", allowed_mentions: { parse: [] }, embeds: [embed] });
	if (!webhook) return console.log(`Not posted to Discord, there is no webhook:\n${body}`);
	// fetch errors carry the URL, which is a secret, so only their code goes on.
	const send = () => fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(30_000) })
		.catch((e) => { throw new Error(`Discord unreachable: ${typeof e.code === "string" ? e.code : e.name}`); });
	let res = await send();
	if (res.status === 429) {
		const { retry_after } = await res.json().catch(() => ({}));
		await Bun.sleep(Math.min(Number(retry_after) || 1, 60) * 1000);
		res = await send();
	}
	if (!res.ok) throw new Error(`Discord answered ${res.status}`);
}

async function exec(bin: string, args: string[], retryMs: number, tries = 3): Promise<string> {
	const p = Bun.spawn([bin, ...args], { stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	if (code === 0) return out;
	// A dropped connection is no reason to give up on this hour.
	if (tries > 1 && /code = Unavailable|server preface|health check failed/.test(err)) {
		await Bun.sleep(retryMs);
		return exec(bin, args, retryMs, tries - 1);
	}
	throw new Error(`ax ${args[0]} ${args[1]}: ${(err || out).trim()}`);
}

// Editing agent.yaml makes an agent with a new name; this removes the old ones.
// Exact version names only, as other people's tasks live on the same server.
// Tasks go first, because a bound workspace or gateway can't be deleted.
async function prune(ax: (...args: string[]) => Promise<string>, current: string) {
	for (const kind of ["task", "workspace", "gateway"]) {
		const version = new RegExp(`^(cluster-watch-[0-9a-f]{8})${kind === "gateway" ? "(-setup)?" : ""}$`);
		for (const row of (await ax("get", `${kind}s`)).split("\n").slice(1)) {
			const name = row.split(/\s+/)[0];
			const agent = version.exec(name)?.[1];
			if (agent && agent !== current) await ax("delete", kind, name).catch((e) => console.error(e.message));
		}
	}
}

type Options = { name: string; file: string; ax: string; webhook?: string; port?: number; waitMs?: number; retryMs?: number };

// One check. True when the report reached Discord and the sandbox is asleep.
export async function run({ name, file, ax: bin, webhook, port = 8080, waitMs = 12 * 60_000, retryMs = 5000 }: Options) {
	const ax = (...args: string[]) => exec(bin, args, retryMs);
	// Resolves with nothing once the report is on Discord, else with why not.
	const outcome = Promise.withResolvers<string | undefined>();
	let answered = false; // the first answer wins, so a sandbox can't post twice
	let reported = false; // the sandbox did its part, whatever fails after this
	const server = Bun.serve({
		port,
		idleTimeout: 120, // the reply waits for Discord, longer than the default 10s
		maxRequestBodySize: 128 * 1024,
		async fetch(request) {
			const route = `${request.method} ${new URL(request.url).pathname}`;
			if (route !== "POST /report" && route !== "POST /failed") return new Response("not found", { status: 404 });
			const text = await request.text();
			if (answered) return new Response("already answered", { status: 409 });
			if (route === "POST /failed") {
				answered = true;
				outcome.resolve(`the agent could not finish: ${text}`);
				return new Response("ok");
			}
			let report: any, wrong: string | undefined;
			try { wrong = validate((report = JSON.parse(text))); } catch { wrong = "not JSON"; }
			answered = true;
			if (wrong) {
				outcome.resolve(`the report was refused: ${wrong}`);
				return new Response(wrong, { status: 400 });
			}
			reported = true;
			// Discord first: the sandbox remembers a report only after a 200.
			return post(webhook, render(report)).then(
				() => (outcome.resolve(undefined), new Response("ok")),
				(e) => (outcome.resolve(e.message), new Response("could not post to Discord", { status: 502 })),
			);
		},
	});

	try {
		// Asleep first: `resume` starts nothing in a sandbox that is still awake
		// because the last job died before it could suspend it.
		await ax("suspend", "task", name).catch((e) => {
			if (e.message.includes("NotFound")) return ax("apply", "-f", file);
			console.error(e.message);
		});
		// A slow start can outlast ax. Asking again is safe, as it won't start twice.
		const wake = () => ax("resume", "task", name);
		await wake().catch((e) => {
			if (/deadline/i.test(e.message)) return wake();
			throw e;
		});
		const timer = setTimeout(() => {
			// A delivery already in progress gets to finish.
			if (!answered) outcome.resolve(`no report after ${waitMs / 1000}s`);
			answered = true;
		}, waitMs);
		const failure = await outcome.promise;
		clearTimeout(timer);
		if (failure !== undefined) throw new Error(failure);
		await server.stop(); // lets the 200 out before the sandbox is frozen
		await ax("suspend", "task", name);
		await prune(ax, name).catch((e) => console.error(e.message));
		return true;
	} catch (e) {
		const why = (e as Error).message;
		console.error(why);
		await server.stop();
		// Said out loud, because silence would look like a healthy cluster.
		const embed = { title: "cluster-watch itself failed", color: RED, description: flat(why).slice(0, 1500) };
		await post(webhook, embed).catch((e) => console.error(e.message));
		// Keep a sandbox that reported, and its memory. Any other may be what
		// broke, so the next hour builds a fresh one.
		if (reported) await ax("suspend", "task", name).catch((e) => console.error(e.message));
		else for (const kind of ["task", "workspace"]) await ax("delete", kind, name).catch(() => {});
		return false;
	}
}

if (import.meta.main) {
	const { AGENT_NAME, AGENT_FILE, AX = "/app/ax-direct", DISCORD_WEBHOOK_URL } = process.env;
	if (!AGENT_NAME || !AGENT_FILE) throw new Error("set AGENT_NAME and AGENT_FILE");
	const ok = await run({ name: AGENT_NAME, file: AGENT_FILE, ax: AX, webhook: DISCORD_WEBHOOK_URL });
	process.exit(ok ? 0 : 1);
}
