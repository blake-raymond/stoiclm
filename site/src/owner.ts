import { clientIp, noteOwnerSignInFailure, ownerSignInBlocked } from "./access.ts";
import { OWNER_TOKEN_MIN_LENGTH } from "./config.ts";
import { clearOwnerCookie, ownerCookie, ownerCookieValid, requestIsSecure } from "./cookies.ts";
import { json } from "./http.ts";

const MAX_OWNER_BODY = 2_000;

export function ownerToken(env: Env): string | undefined {
  const value = env.OLDCOUNSEL_OWNER_TOKEN;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length < OWNER_TOKEN_MIN_LENGTH || trimmed.length > 200) return undefined;
  return trimmed;
}

/**
 * Compare two secrets without leaking the expected length or a matching prefix.
 * Both sides are hashed to 32 bytes first. The digest compare does not return
 * early on the secret itself.
 */
export async function equalSecret(provided: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const left = new Uint8Array(leftDigest);
  const right = new Uint8Array(rightDigest);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(left, right);
  }
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return diff === 0;
}

export async function requestIsOwner(request: Request, env: Env, now: number): Promise<boolean> {
  const token = ownerToken(env);
  if (!token) return false;
  return ownerCookieValid(request, token, now);
}

function privateHeaders(headers: Headers): Headers {
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-robots-tag", "noindex");
  return headers;
}

function redirect(location: string, extra?: Headers): Response {
  const headers = privateHeaders(extra ?? new Headers());
  headers.set("location", location);
  return new Response(null, { status: 303, headers });
}

function page(state: "form" | "denied" | "locked" | "unavailable" | "signed-in"): string {
  const note = state === "denied"
    ? "<p>That didn't match.</p>"
    : state === "locked"
      ? "<p>Too many attempts from this network. Wait an hour, then try again.</p>"
      : state === "unavailable"
        ? "<p>Sign-in isn't available right now.</p>"
        : "";
  const form = state === "signed-in"
    ? `<p>You're signed in.</p>
       <p><a class="cta" href="/chat">Continue</a></p>
       <form method="post" action="/api/owner/logout"><button class="text-button" type="submit">Sign out</button></form>`
    : `<form method="post" action="/api/owner/session" autocomplete="on">
         <label class="sr" for="owner-name">Name</label>
         <input id="owner-name" name="username" autocomplete="username" value="owner" readonly hidden>
         <label class="sr" for="owner-token">Token</label>
         <input class="field" id="owner-token" name="token" type="password" autocomplete="current-password" required>
         <button class="cta" type="submit">Sign in</button>
       </form>
       ${note}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>Sign in · Old Counsel</title>
<link rel="stylesheet" href="/site.css">
</head>
<body>
<header class="top"><div class="wrap"><a class="mark" href="/">Old Counsel</a></div></header>
<main class="wrap" style="padding:2.5rem 0 4rem">
<h1>Sign in</h1>
<p class="lede">Private entrance. The token stays in the form, not the address bar.</p>
${form}
</main>
<script src="/owner.js"></script>
</body>
</html>`;
}

function html(state: "form" | "denied" | "locked" | "unavailable" | "signed-in"): Response {
  const headers = privateHeaders(new Headers());
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set(
    "content-security-policy",
    "default-src 'self'; style-src 'self'; script-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
  return new Response(page(state), { status: 200, headers });
}

export async function handleOwnerPage(request: Request, env: Env, now: number): Promise<Response> {
  const url = new URL(request.url);
  const allowed = new Set(["denied", "locked", "unavailable"]);
  const stray = [...url.searchParams.keys()].some((key) => !allowed.has(key));
  if (stray || url.searchParams.has("token")) {
    return redirect("/owner");
  }
  if (request.method === "HEAD") {
    const response = html("form");
    return new Response(null, { status: 200, headers: response.headers });
  }
  if (await requestIsOwner(request, env, now)) return html("signed-in");
  if (url.searchParams.get("denied") === "1") return html("denied");
  if (url.searchParams.get("locked") === "1") return html("locked");
  if (url.searchParams.get("unavailable") === "1") return html("unavailable");
  if (await ownerSignInBlocked(env.DB, clientIp(request), now)) return html("locked");
  return html("form");
}

async function submittedToken(request: Request): Promise<string> {
  const declared = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > MAX_OWNER_BODY) return "";
  const text = await request.text();
  if (text.length > MAX_OWNER_BODY) return "";
  const type = (request.headers.get("content-type") || "").toLowerCase();
  if (type.includes("application/json")) {
    try {
      const parsed = JSON.parse(text) as { token?: unknown };
      return typeof parsed.token === "string" ? parsed.token.trim() : "";
    } catch {
      return "";
    }
  }
  if (type.includes("application/x-www-form-urlencoded")) {
    return (new URLSearchParams(text).get("token") ?? "").trim();
  }
  return "";
}

function wantsJson(request: Request): boolean {
  return (request.headers.get("content-type") || "").toLowerCase().includes("application/json");
}

export async function handleOwnerSession(request: Request, env: Env, now: number): Promise<Response> {
  const jsonMode = wantsJson(request);
  const expected = ownerToken(env);
  const ip = clientIp(request);
  if (!expected) {
    console.error(JSON.stringify({ message: "owner sign-in unavailable" }));
    if (jsonMode) return json({ ok: false, code: "unconfigured" }, 503, privateHeaders(new Headers()));
    return redirect("/owner?unavailable=1");
  }
  if (await ownerSignInBlocked(env.DB, ip, now)) {
    if (jsonMode) return json({ ok: false, code: "rate_limit" }, 429, privateHeaders(new Headers()));
    return redirect("/owner?locked=1");
  }
  const provided = await submittedToken(request);
  const matches = await equalSecret(provided, expected);
  if (!matches) {
    await noteOwnerSignInFailure(env.DB, ip, now);
    const locked = await ownerSignInBlocked(env.DB, ip, now);
    if (locked) console.log(JSON.stringify({ message: "owner sign-in locked" }));
    if (jsonMode) {
      return json(
        { ok: false, code: locked ? "rate_limit" : "unauthorized" },
        locked ? 429 : 401,
        privateHeaders(new Headers()),
      );
    }
    return redirect(locked ? "/owner?locked=1" : "/owner?denied=1");
  }
  const headers = privateHeaders(new Headers());
  headers.append("set-cookie", await ownerCookie(expected, now, requestIsSecure(request)));
  console.log(JSON.stringify({ message: "owner sign-in" }));
  if (jsonMode) return json({ ok: true }, 200, headers);
  headers.set("location", "/chat");
  return new Response(null, { status: 303, headers });
}

export function handleOwnerLogout(request: Request): Response {
  const headers = privateHeaders(new Headers());
  headers.append("set-cookie", clearOwnerCookie(requestIsSecure(request)));
  headers.set("location", "/owner");
  return new Response(null, { status: 303, headers });
}
