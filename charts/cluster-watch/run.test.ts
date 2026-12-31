import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Report, render, run, validate } from "./run";

// Each run starts a dozen processes, which can be slow on a busy machine.
setDefaultTimeout(20_000);

const NAME = "cluster-watch-1a2b3c4d";
const NOT_FOUND = `Error: suspending task "${NAME}": rpc error: code = NotFound desc = task not found`;
const DEADLINE = "Error: rpc error: code = DeadlineExceeded desc = context deadline exceeded";
const finding = (status: string, severity: string, name = "media/jellyfin", problem = "is down", cause = "out of memory") =>
	({ status, severity, name, problem, cause }) as Report["findings"][number];
const report: Report = { summary: "One app is down.", findings: [finding("new", "high")] };
const good = JSON.stringify(report);

// Everything the fake ax, the fake Discord and the fake sandbox saw, in order.
let dir: string;
const fixture = (file: string, content: string) => writeFileSync(join(dir, file), content);
const note = (line: string) => appendFileSync(join(dir, "log"), `${line}\n`);
const events = () => readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean);
const axCalls = () => events().filter((e) => !/^(discord|sandbox)/.test(e));

let discord: ReturnType<typeof Bun.serve>;
let posts: any[]; // what Discord received
let replies: Response[]; // what Discord answers, in turn; then 204
let slow: number; // ms Discord takes to answer
let logged: string[]; // everything run() printed

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "cluster-watch-"));
	fixture("log", "");
	// `ax get tasks` is answered by the file get-tasks, or fails with what is in
	// get-tasks.err, or only the first time with what is in get-tasks.once.
	fixture("ax", `#!/bin/sh
echo "$*" >>'${dir}/log'
f='${dir}'/"$1-$2"
if [ -f "$f.once" ]; then cat "$f.once" >&2; rm "$f.once"; exit 1; fi
if [ -f "$f.err" ]; then cat "$f.err" >&2; exit 1; fi
if [ -f "$f" ]; then cat "$f"; fi
`);
	chmodSync(join(dir, "ax"), 0o755);
	posts = [];
	replies = [];
	slow = 0;
	discord = Bun.serve({
		port: 0,
		async fetch(request) {
			posts.push(await request.json());
			await Bun.sleep(slow);
			note("discord");
			return replies.shift() ?? new Response(null, { status: 204 });
		},
	});
	logged = [];
	for (const method of ["log", "error"] as const)
		spyOn(console, method).mockImplementation((...args) => void logged.push(args.join(" ")));
});

afterEach(() => {
	(console.log as any).mockRestore();
	(console.error as any).mockRestore();
	discord.stop(true);
	rmSync(dir, { recursive: true, force: true });
});

function freePort() {
	const server = Bun.serve({ port: 0, fetch: () => new Response() });
	const { port } = server;
	server.stop(true);
	return port!;
}

function start(options: { webhook?: string; waitMs?: number } = {}) {
	const port = freePort();
	const webhook = new URL("/api/webhooks/s3cret", discord.url).href;
	const done = run({ name: NAME, file: "/agent/agent.yaml", ax: join(dir, "ax"), webhook, port, waitMs: 10_000, retryMs: 5, ...options });
	// The sandbox: it says something once it has been woken.
	async function sandbox(path: string, body: string) {
		while (!events().includes(`resume task ${NAME}`)) await Bun.sleep(5);
		const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body, keepalive: false });
		note(`sandbox got ${res.status}`);
		return res.status;
	}
	return { done, sandbox };
}

const failurePost = () => posts.find((p) => p.embeds[0].title === "cluster-watch itself failed")?.embeds[0];
const thrownAway = [`delete task ${NAME}`, `delete workspace ${NAME}`];

describe("a run", () => {
	test("first one builds the agent, posts its report, then suspends it", async () => {
		fixture("suspend-task.once", NOT_FOUND);
		slow = 50;
		const { done, sandbox } = start();
		expect(await sandbox("/report", good)).toBe(200);
		expect(await done).toBe(true);
		expect(axCalls()).toEqual([
			`suspend task ${NAME}`,
			"apply -f /agent/agent.yaml",
			`resume task ${NAME}`,
			`suspend task ${NAME}`,
			"get tasks",
			"get workspaces",
			"get gateways",
		]);
		// Posted before the sandbox heard 200, and before it was frozen.
		expect(events().indexOf("discord")).toBeLessThan(events().indexOf("sandbox got 200"));
		expect(events().indexOf("discord")).toBeLessThan(events().lastIndexOf(`suspend task ${NAME}`));
		expect(posts).toEqual([{ username: "cluster-watch", allowed_mentions: { parse: [] }, embeds: [render(report)] }]);
	});

	test("later one only wakes it, once it is surely asleep", async () => {
		const { done, sandbox } = start();
		await sandbox("/report", good);
		expect(await done).toBe(true);
		expect(axCalls().slice(0, 3)).toEqual([`suspend task ${NAME}`, `resume task ${NAME}`, `suspend task ${NAME}`]);
	});

	test("deletes older versions, and nothing else", async () => {
		const table = (...names: string[]) =>
			["NAME   ATESPACE   STATE", ...names.map((n) => `${n}   default   x`), ""].join("\n");
		const others = [NAME, "chat-poc-e6a884bd", "cluster-watch-notes", "cluster-watch-0000000000", "my-cluster-watch-00000000"];
		fixture("get-tasks", table("cluster-watch-00000000", ...others));
		fixture("get-workspaces", table("cluster-watch-00000000", ...others, "cluster-watch-00000000-setup"));
		fixture("get-gateways", table("cluster-watch-00000000", "cluster-watch-00000000-setup", `${NAME}-setup`, ...others));
		fixture("delete-workspace.err", "Error: still bound");
		const { done, sandbox } = start();
		await sandbox("/report", good);
		expect(await done).toBe(true); // a failed cleanup is only logged
		expect(axCalls().filter((c) => c.startsWith("delete"))).toEqual([
			"delete task cluster-watch-00000000",
			"delete workspace cluster-watch-00000000",
			"delete gateway cluster-watch-00000000",
			"delete gateway cluster-watch-00000000-setup",
		]);
		expect(logged.join()).toContain("still bound");
	});

	test("takes one report, and nothing at other addresses", async () => {
		slow = 50;
		const { done, sandbox } = start();
		expect(await sandbox("/elsewhere", good)).toBe(404);
		expect(posts).toEqual([]);
		const first = sandbox("/report", good);
		while (!posts.length) await Bun.sleep(5);
		expect(await sandbox("/report", good)).toBe(409);
		expect(await first).toBe(200);
		expect(await done).toBe(true);
		expect(posts).toHaveLength(1);
	});

	test("wakes the sandbox again when the first call times out", async () => {
		fixture("resume-task.once", DEADLINE);
		const { done, sandbox } = start();
		expect(await sandbox("/report", good)).toBe(200);
		expect(await done).toBe(true);
		expect(axCalls().filter((c) => c === `resume task ${NAME}`)).toHaveLength(2);
	});

	test("waits out a 429 and tries again", async () => {
		replies = [Response.json({ retry_after: 0.05 }, { status: 429 })];
		const { done, sandbox } = start();
		expect(await sandbox("/report", good)).toBe(200);
		expect(await done).toBe(true);
		expect(posts).toHaveLength(2);
	});

	test("with no webhook, prints the message and carries on", async () => {
		const { done, sandbox } = start({ webhook: undefined });
		expect(await sandbox("/report", good)).toBe(200);
		expect(await done).toBe(true);
		expect(logged[0]).toStartWith("Not posted to Discord, there is no webhook:\n");
		expect(JSON.parse(logged[0].split("\n")[1]).embeds).toEqual([render(report)]);
		expect(posts).toEqual([]);
		expect(axCalls()).toContain(`suspend task ${NAME}`);
	});
});

describe("a run that fails says so, and throws away a sandbox that did not report", () => {
	test("the agent gives up", async () => {
		const { done, sandbox } = start();
		expect(await sandbox("/failed", "boom:\nout of `credit` @everyone")).toBe(200);
		expect(await done).toBe(false);
		expect(failurePost().description).toBe("the agent could not finish: boom: out of credit @everyone");
		expect(posts[0].allowed_mentions).toEqual({ parse: [] });
		expect(axCalls().slice(-2)).toEqual(thrownAway);
		expect(axCalls().filter((c) => c === `suspend task ${NAME}`)).toHaveLength(1); // the one at the start
	});

	test("nothing comes back in time", async () => {
		expect(await start({ waitMs: 200 }).done).toBe(false);
		expect(failurePost().description).toBe("no report after 0.2s");
		expect(axCalls().slice(-2)).toEqual(thrownAway);
	});

	for (const bad of ["not json", `{"summary":"x"}`])
		test(`the report is ${bad}`, async () => {
			const { done, sandbox } = start();
			expect(await sandbox("/report", bad)).toBe(400);
			expect(await done).toBe(false);
			expect(failurePost().description).toStartWith("the report was refused: ");
			expect(posts).toHaveLength(1);
			expect(axCalls().slice(-2)).toEqual(thrownAway);
		});

	test("ax stays unreachable, after three tries", async () => {
		for (const verb of ["suspend", "resume"]) fixture(`${verb}-task.err`, "Error: rpc error: code = Unavailable");
		fixture("delete-task.err", "Error: also down");
		expect(await start().done).toBe(false);
		expect(failurePost().description).toContain("Unavailable");
		expect(axCalls()).toEqual([
			...Array(3).fill(`suspend task ${NAME}`),
			...Array(3).fill(`resume task ${NAME}`),
			...thrownAway,
		]);
	});

	test("it never wakes up", async () => {
		fixture("resume-task.err", DEADLINE);
		expect(await start().done).toBe(false);
		expect(failurePost().description).toContain("DeadlineExceeded");
	});

	test("ax refuses to wake it", async () => {
		fixture("resume-task.err", "Error: no worker has room for the actor");
		expect(await start().done).toBe(false);
		expect(failurePost().description).toContain("no worker has room");
		expect(axCalls()).toEqual([`suspend task ${NAME}`, `resume task ${NAME}`, ...thrownAway]);
	});

	test("the sandbox cannot be suspended", async () => {
		fixture("suspend-task.err", "Error: no such actor");
		const { done, sandbox } = start();
		await sandbox("/report", good);
		expect(await done).toBe(false);
		expect(failurePost().description).toContain("no such actor");
	});

	test("Discord refuses the report", async () => {
		replies = [new Response("", { status: 500 }), new Response("", { status: 500 })];
		const { done, sandbox } = start();
		expect(await sandbox("/report", good)).toBe(502);
		expect(await done).toBe(false);
		expect(failurePost().description).toBe("Discord answered 500");
		// It reported, so it keeps its memory; not having heard 200, it will
		// report the same things as new next time.
		expect(axCalls()).toEqual([`suspend task ${NAME}`, `resume task ${NAME}`, `suspend task ${NAME}`]);
	});

	test("Discord is unreachable, and the webhook stays out of the log", async () => {
		const { done, sandbox } = start({ webhook: "http://127.0.0.1:1/api/webhooks/s3cret" });
		expect(await sandbox("/report", good)).toBe(502);
		expect(await done).toBe(false);
		expect(logged.join()).toContain("Discord unreachable");
		expect(logged.join()).not.toContain("s3cret");
	});
});

describe("validate", () => {
	test("accepts the schema", () => {
		expect(validate(report)).toBeUndefined();
		expect(validate({ summary: "fine", findings: [] })).toBeUndefined();
	});

	test("refuses anything else", () => {
		const bad = [
			null,
			[],
			{ summary: "x" },
			{ summary: 1, findings: [] },
			{ summary: "x", findings: {} },
			{ summary: "x", findings: [], extra: 1 },
			{ summary: "x", findings: [null] },
			{ summary: "x", findings: [finding("gone", "high")] },
			{ summary: "x", findings: [finding("new", "critical")] },
			{ summary: "x", findings: [{ ...finding("new", "high"), status: ["new"] }] },
			{ summary: "x", findings: [{ ...finding("new", "high"), cause: 1 }] },
			{ summary: "x", findings: [{ ...finding("new", "high"), extra: "" }] },
		];
		for (const value of bad) expect(validate(value)).toBeString();
	});
});

describe("render", () => {
	const of = (...findings: Report["findings"]) => render({ summary: "s", findings });

	test("counts in the title, and colours by the worst thing still broken", () => {
		expect(of()).toEqual({ title: "All good", color: 0x57f287, description: "s" });
		expect(of(finding("new", "high")).color).toBe(0xed4245);
		expect(of(finding("ongoing", "low")).color).toBe(0xfaa61a);
		expect(of(finding("fixed", "high"))).toMatchObject({ title: "1 fixed", color: 0x57f287 });
		const mixed = ["ongoing", "fixed", "new", "ongoing", "new", "ongoing"].map((s) => finding(s, "medium"));
		expect(of(...mixed).title).toBe("2 new, 3 ongoing, 1 fixed");
	});

	test("groups the findings, keeping each text on its line", () => {
		const { description } = of(
			finding("fixed", "low", "c/c"),
			finding("ongoing", "medium", "b/b", "restarts", "not shown"),
			finding("new", "high", "a/`a`", "is\n**down**", "log said:\r\n@everyone ``` [Grafana](https://evil.example)"),
		);
		expect(description).toBe(
			"s\n\n**New**\n🔴 `a/a` is **down**\nlog said: @everyone [Grafana] (https://evil.example)\n\n**Still broken**\n🟠 `b/b` restarts\n\n**Fixed**\n✅ `c/c`",
		);
	});

	test("drops whole findings to fit in 4096 characters", () => {
		const many = Array.from({ length: 100 }, (_, i) => finding("new", "low", `ns/app-${i}`, "is down", `${"x".repeat(90)}END`));
		const { title, description } = of(...many);
		expect(title).toBe("100 new");
		expect(description.length).toBeLessThanOrEqual(4096);
		const shown = description.match(/⚪/g)!.length;
		expect(description.match(/END/g)!.length).toBe(shown);
		expect(description).toEndWith(`END\n\n…and ${100 - shown} more`);
		expect(render({ summary: "y".repeat(9000), findings: [] }).description.length).toBeLessThanOrEqual(4096);
	});
});
