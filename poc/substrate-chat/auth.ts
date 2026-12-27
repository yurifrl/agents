import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const cookie = "__Host-ax-chat";
const lifetime = 12 * 60 * 60;
const page = (error = "") => new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Substrate chat</title>
<style>
body{margin:0;background:#f5f7fa;color:#182834;font:16px system-ui;display:grid;min-height:100svh;place-items:center}
main{width:min(22rem,80%)}h1{letter-spacing:-.04em;margin:0 0 8px}p{color:#495c68;margin:0 0 2rem}
input,button{display:block;width:100%;box-sizing:border-box;border-radius:8px;padding:12px;font:inherit}
input{margin:6px 0 20px;border:1px solid #abbac3}button{background:#13574e;color:white;border:0;cursor:pointer}
[role=alert]{color:#a82918;margin:0 0 1rem}
</style><main><h1>Substrate chat</h1><p>Sign in with your Dex owner credentials.</p>
${error ? '<p role="alert">Sign-in failed. Check your credentials or try again later.</p>' : ""}
<form action="/login" method="post">
<label>Username<input name="username" autocomplete="username" required></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<button>Sign in</button></form></main></html>`, {
	status: error ? 401 : 200, headers: {"Content-Type":"text/html; charset=utf-8"},
});

export function ownerAccess(origin: string, hashFile: string) {
	const host = new URL(origin).host;
	const sessions = new Map<string, number>();
	let nextAttempt = 0;
	return async (req: Request): Promise<Response | undefined> => {
		const path = new URL(req.url).pathname;
		if (req.headers.get("host") !== host ||
			(req.method !== "GET" && req.headers.get("origin") !== origin))
			return new Response("Forbidden", {status: 403});
		const now = Date.now();
		for (const [id, expiry] of sessions) if (expiry <= now) sessions.delete(id);
		const token = new Bun.CookieMap(req.headers.get("cookie") ?? "").get(cookie);
		if (req.method === "POST" && path === "/logout") {
			if (token) sessions.delete(token);
			return new Response(null, {status:303, headers:{Location:"/", "Set-Cookie":`${cookie}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict`}});
		}
		if (req.method === "POST" && path === "/login") {
			if (now < nextAttempt) return new Response("Try again shortly", {status:429});
			nextAttempt = now + 1000;
			if (!req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded") ||
				Number(req.headers.get("content-length") ?? Infinity) > 2048) return page("failed");
			const fields = new URLSearchParams(await req.text());
			const password = fields.get("password") ?? "";
			const hash = readFileSync(hashFile,"utf8").trim();
			if (fields.get("username") !== "yuri" || !password || !await Bun.password.verify(password, hash))
				return page("failed");
			const id = randomBytes(32).toString("hex");
			sessions.set(id, now + lifetime * 1000);
			return new Response(null, {status:303, headers:{Location:"/", "Set-Cookie":`${cookie}=${id}; Max-Age=${lifetime}; Path=/; Secure; HttpOnly; SameSite=Strict`}});
		}
		if (token && sessions.has(token)) return;
		if (path === "/" && req.method === "GET") return page();
		return Response.json({error:"Sign in required"}, {status:401});
	};
}
