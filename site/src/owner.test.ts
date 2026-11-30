import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { hashEmail } from "./access.ts";
import { handleAccess, handleChat, type HandlerDeps } from "./chat.ts";
import {
  FREE_CONVERSATION_REPLIES,
  MONTHLY_REPLY_CAP,
  OWNER_AUTH_FAILURES_PER_HOUR,
  OWNER_CHAT_MODEL,
} from "./config.ts";
import { accessCookie, ownerCookie } from "./cookies.ts";
import { grantAccess } from "./checkout.ts";
import {
  equalSecret,
  handleOwnerLogout,
  handleOwnerPage,
  handleOwnerSession,
  ownerToken,
} from "./owner.ts";
import { openTestDb } from "./testing/d1.ts";

const SECRET = "test-access-secret-value";
const KEY = "sk-or-test-key-do-not-log";
const TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const PROMPT = "SYSTEM-PROMPT-BYTES\n";
const NOW = Date.UTC(2026, 10, 23, 12, 0, 0);

function env(db: D1Database, extra: Partial<Env> = {}): Env {
  return {
    DB: db,
    OPENROUTER_API_KEY: KEY,
    ACCESS_SIGNING_SECRET: SECRET,
    OLDCOUNSEL_OWNER_TOKEN: TOKEN,
    OPENROUTER_API_BASE: "http://openrouter.test/v1/chat/completions",
    ...extra,
  } as Env;
}

function sse(text = "A private reply."): Response {
  const body = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: {
        cost: 0.07,
        prompt_tokens: 308000,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 300000, cache_write_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 12 },
      },
    })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function deps(fetchImpl: typeof fetch): HandlerDeps {
  return { fetchImpl, now: () => NOW, systemPrompt: PROMPT };
}

function cookieJar(response: Response, current = ""): string {
  const next = new Map<string, string>();
  for (const part of current.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) next.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  for (const row of response.headers.getSetCookie()) {
    const pair = row.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0) next.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return [...next.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

async function signIn(db: D1Database, token: string, ip = "203.0.113.50", https = false): Promise<Response> {
  return handleOwnerSession(new Request(`${https ? "https" : "http"}://oldcounsel.com/api/owner/session`, {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ token }),
  }), env(db), NOW);
}

async function postChat(
  db: D1Database,
  fetchImpl: typeof fetch,
  cookie: string,
  content: string,
  extra: Partial<Env> = {},
): Promise<Response> {
  return handleChat(new Request("http://127.0.0.1/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, "CF-Connecting-IP": "203.0.113.8" },
    body: JSON.stringify({ messages: [{ role: "user", content }] }),
  }), env(db, extra), deps(fetchImpl));
}

function silence(): { text: () => string; restore: () => void } {
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  const warn = console.warn;
  const take = (...args: unknown[]) => {
    lines.push(args.map((part) => String(part)).join(" "));
  };
  console.log = take;
  console.error = take;
  console.warn = take;
  return {
    text: () => lines.join("\n"),
    restore: () => {
      console.log = log;
      console.error = error;
      console.warn = warn;
    },
  };
}

test("secret compare ignores length and does not treat a short configured token as set", async () => {
  assert.equal(await equalSecret(TOKEN, TOKEN), true);
  assert.equal(await equalSecret("short", TOKEN), false);
  assert.equal(await equalSecret(TOKEN + "x", TOKEN), false);
  assert.equal(await equalSecret("", TOKEN), false);
  const { db } = openTestDb();
  assert.equal(ownerToken(env(db, { OLDCOUNSEL_OWNER_TOKEN: "too-short" })), undefined);
  assert.equal(ownerToken(env(db, { OLDCOUNSEL_OWNER_TOKEN: `  ${TOKEN}  ` })), TOKEN);
});

test("sign-in sets an HttpOnly cookie and never echoes the token", async () => {
  const { db } = openTestDb();
  const logs = silence();
  try {
    const response = await signIn(db, TOKEN, "203.0.113.50", true);
    assert.equal(response.status, 200);
    const body = await response.text();
    const setCookie = response.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /oc_owner=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Secure/);
    assert.equal(setCookie.includes(TOKEN), false);
    assert.equal(body.includes(TOKEN), false);
    assert.equal(logs.text().includes(TOKEN), false);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    const httpCookie = await signIn(db, TOKEN, "203.0.113.51", false);
    assert.equal((httpCookie.headers.get("set-cookie") ?? "").includes("Secure"), false);
  } finally {
    logs.restore();
  }
});

test("a query-string token is ignored and stripped", async () => {
  const { db } = openTestDb();
  const logs = silence();
  try {
    const posted = await handleOwnerSession(new Request(
      `http://oldcounsel.com/api/owner/session?token=${TOKEN}`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "203.0.113.60" },
        body: "token=not-the-token-and-not-close-at-all",
      },
    ), env(db), NOW);
    assert.equal(posted.status, 303);
    assert.equal(posted.headers.get("location"), "/owner?denied=1");
    assert.equal((posted.headers.get("set-cookie") ?? "").includes("oc_owner"), false);
    const page = await handleOwnerPage(new Request(
      `http://oldcounsel.com/owner?token=${TOKEN}&denied=1`,
    ), env(db), NOW);
    assert.equal(page.status, 303);
    assert.equal(page.headers.get("location"), "/owner");
    assert.equal((await page.text()).includes(TOKEN), false);
    assert.equal((page.headers.get("location") ?? "").includes(TOKEN), false);
    assert.equal(logs.text().includes(TOKEN), false);
  } finally {
    logs.restore();
  }
});

test("wrong sign-ins lock the IP without locking a different IP", async () => {
  const { db } = openTestDb();
  for (let index = 0; index < OWNER_AUTH_FAILURES_PER_HOUR - 1; index += 1) {
    const response = await signIn(db, `wrong-token-${index}-xxxxxxxxxxxx`, "203.0.113.70");
    assert.equal(response.status, 401);
  }
  const locking = await signIn(db, "wrong-token-last-xxxxxxxxxxxx", "203.0.113.70");
  assert.equal(locking.status, 429);
  const blocked = await signIn(db, TOKEN, "203.0.113.70");
  assert.equal(blocked.status, 429);
  const other = await signIn(db, TOKEN, "203.0.113.71");
  assert.equal(other.status, 200);
  const buckets = await db.prepare("SELECT bucket FROM chat_limits").all<{ bucket: string }>();
  for (const row of buckets.results ?? []) {
    assert.match(row.bucket, /^owner-auth:/);
    assert.equal(row.bucket.startsWith("anon:"), false);
    assert.equal(row.bucket.startsWith("ip:"), false);
  }
});

test("a forged cookie and a signed-out cookie are not owner sessions", async () => {
  const { db } = openTestDb();
  const forged = await ownerCookie("not-the-owner-token-0123456789abcdef", NOW, false);
  const forgedAccess = await handleAccess(new Request("http://127.0.0.1/api/access", {
    headers: { cookie: forged },
  }), env(db), NOW);
  const forgedView = await forgedAccess.json() as { tier: string; replies_limit: number };
  assert.equal(forgedView.tier, "free");
  assert.equal(forgedView.replies_limit, FREE_CONVERSATION_REPLIES);

  const signed = await signIn(db, TOKEN);
  const cookie = cookieJar(signed);
  const out = handleOwnerLogout(new Request("https://oldcounsel.com/api/owner/logout", { method: "POST" }));
  assert.equal(out.status, 303);
  assert.match(out.headers.get("set-cookie") ?? "", /oc_owner=;/);
  assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);
  const after = await handleAccess(new Request("https://oldcounsel.com/api/access", {
    headers: { cookie: cookieJar(out, cookie) },
  }), env(db), NOW);
  assert.equal((await after.json() as { tier: string }).tier, "free");
});

test("owner chat uses Carbon, skips every app cap, and does not meter customers", async () => {
  const { db } = openTestDb();
  const calls: Array<{ model: string; provider?: { only: string[] }; session_id?: string; messages: unknown[] }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(String(input).includes("openrouter.ai"), false);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal(headers.get("cookie"), null);
    const body = String(init?.body ?? "");
    assert.equal(body.includes(TOKEN), false);
    assert.equal(body.includes(KEY), false);
    calls.push(JSON.parse(body));
    return sse();
  };
  const logs = silence();
  try {
    const signed = await signIn(db, TOKEN, "203.0.113.80");
    const ownerCookieHeader = cookieJar(signed);
    let customerCookie = "";
    for (let index = 0; index < FREE_CONVERSATION_REPLIES; index += 1) {
      const response = await postChat(db, fetchImpl, customerCookie, `Trouble ${index}`);
      assert.equal(response.status, 200);
      customerCookie = cookieJar(response, customerCookie);
      await response.text();
    }
    const capped = await postChat(db, fetchImpl, customerCookie, "One more");
    assert.equal(capped.status, 402);
    assert.equal((await capped.json() as { code: string }).code, "free_limit");
    const spendBefore = await db.prepare("SELECT micro_usd FROM spend_daily").first<{ micro_usd: number }>();

    const owner = await postChat(db, fetchImpl, ownerCookieHeader, "Owner, after the free cap");
    assert.equal(owner.status, 200);
    assert.match(await owner.text(), /private reply/);
    const spendAfter = await db.prepare("SELECT micro_usd FROM spend_daily").first<{ micro_usd: number }>();
    assert.equal(spendAfter?.micro_usd, spendBefore?.micro_usd);
    assert.equal(spendBefore?.micro_usd, FREE_CONVERSATION_REPLIES * 70_000);
    const access = await handleAccess(new Request("http://127.0.0.1/api/access", {
      headers: { cookie: ownerCookieHeader },
    }), env(db), NOW);
    const view = await access.json() as { tier: string; code: string | null; replies_limit?: number };
    assert.equal(view.tier, "owner");
    assert.equal(view.code, null);
    assert.equal(view.replies_limit, undefined);

    const stillCapped = await postChat(db, fetchImpl, customerCookie, "Still the customer");
    assert.equal(stillCapped.status, 402);

    const free = await db.prepare(
      "SELECT SUM(replies) AS n FROM usage_counters WHERE period = 'free'",
    ).first<{ n: number }>();
    assert.equal(free?.n, FREE_CONVERSATION_REPLIES);
    assert.equal(logs.text().includes(TOKEN), false);
  } finally {
    logs.restore();
  }

  const customerCall = calls[0];
  const ownerCall = calls.at(-1);
  assert.ok(customerCall);
  assert.ok(ownerCall);
  assert.equal(customerCall.model, "anthropic/claude-sonnet-5.5");
  assert.deepEqual(customerCall.provider?.only, ["claude-on-aws"]);
  assert.equal(customerCall.session_id, undefined);
  assert.equal(JSON.stringify(customerCall).split("cache_control").length - 1, 1);
  assert.equal(ownerCall.model, OWNER_CHAT_MODEL);
  assert.equal(ownerCall.provider, undefined);
  assert.equal(ownerCall.session_id, "oldcounsel-owner");
  assert.equal(JSON.stringify(ownerCall).includes("cache_control"), false);
  const ownerSystem = ownerCall.messages[0] as { content: string };
  const customerSystem = customerCall.messages[0] as { content: Array<{ text: string }> };
  assert.equal(ownerSystem.content, PROMPT);
  assert.equal(customerSystem.content[0].text, PROMPT);
  assert.equal(logsIncludeToken(calls), false);
});

function logsIncludeToken(calls: unknown[]): boolean {
  return JSON.stringify(calls).includes(TOKEN);
}

test("owner usage does not move a paid cap, a spend guard, or a rate limit", async () => {
  const { db } = openTestDb();
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return sse("Still open.");
  };
  await grantAccess(db, SECRET, {
    sessionId: "cs_test_owner_cap",
    email: "buyer@example.com",
    customerId: "cus_test_owner_cap",
    kind: "subscription",
    subscriptionId: "sub_test_owner_cap",
  }, NOW);
  const emailHash = await hashEmail(SECRET, "buyer@example.com");
  await db.prepare(
    "INSERT INTO usage_counters (subject, period, replies) VALUES (?1, ?2, ?3)",
  ).bind(`paid:${emailHash}`, "month:2026-11", MONTHLY_REPLY_CAP).run();
  const grant = await db.prepare("SELECT id FROM access_grants").first<{ id: string }>();
  assert.ok(grant);
  const paid = await accessCookie(grant.id, SECRET, NOW, false);
  const signed = await signIn(db, TOKEN, "203.0.113.90");
  const both = `${paid}; ${cookieJar(signed)}`;
  const owner = await postChat(db, fetchImpl, both, "Owner beside a capped plan");
  assert.equal(owner.status, 200);
  await owner.text();
  const paidOnly = await postChat(db, fetchImpl, paid, "The buyer is still capped");
  assert.equal(paidOnly.status, 429);
  assert.equal((await paidOnly.json() as { code: string }).code, "monthly_cap");
  const used = await db.prepare(
    "SELECT replies FROM usage_counters WHERE subject = ?1",
  ).bind(`paid:${emailHash}`).first<{ replies: number }>();
  assert.equal(used?.replies, MONTHLY_REPLY_CAP);

  const guardedDb = openTestDb().db;
  let guardedCalls = 0;
  const guardedFetch: typeof fetch = async () => {
    guardedCalls += 1;
    return sse("Owner passed the guard.");
  };
  const guarded = await postChat(guardedDb, guardedFetch, "", "Customer", { DAILY_SPEND_LIMIT_USD: "0.50" });
  assert.equal(guarded.status, 503);
  assert.equal((await guarded.json() as { code: string }).code, "spend_guard");
  const ownerSigned = await signIn(guardedDb, TOKEN, "203.0.113.91");
  const ownerPastGuard = await postChat(guardedDb, guardedFetch, cookieJar(ownerSigned), "Owner", {
    DAILY_SPEND_LIMIT_USD: "0.50",
  });
  assert.equal(ownerPastGuard.status, 200);
  await ownerPastGuard.text();
  const customerAgain = await postChat(guardedDb, guardedFetch, "", "Customer again", { DAILY_SPEND_LIMIT_USD: "0.50" });
  assert.equal(customerAgain.status, 503);
  const spend = await guardedDb.prepare("SELECT micro_usd FROM spend_daily").first<{ micro_usd: number }>();
  assert.equal(spend?.micro_usd ?? 0, 0);
  assert.equal(guardedCalls, 1);

  const limitedDb = openTestDb().db;
  const limitedFetch: typeof fetch = async () => sse("Yes.");
  const first = await handleChat(new Request("http://127.0.0.1/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.92" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] }),
  }), env(limitedDb, { CHAT_RATE_ANON_PER_HOUR: "1", CHAT_RATE_IP_PER_HOUR: "10" }), deps(limitedFetch));
  assert.equal(first.status, 200);
  await first.text();
  const before = await limitedDb.prepare("SELECT SUM(hits) AS n FROM chat_limits").first<{ n: number }>();
  const signedLimited = await signIn(limitedDb, TOKEN, "203.0.113.93");
  const ownerLimited = await handleChat(new Request("http://127.0.0.1/api/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: cookieJar(signedLimited),
      "CF-Connecting-IP": "203.0.113.92",
    },
    body: JSON.stringify({ messages: [{ role: "user", content: "Owner is not rate limited" }] }),
  }), env(limitedDb, { CHAT_RATE_ANON_PER_HOUR: "1", CHAT_RATE_IP_PER_HOUR: "10" }), deps(limitedFetch));
  assert.equal(ownerLimited.status, 200);
  await ownerLimited.text();
  const after = await limitedDb.prepare(
    "SELECT SUM(hits) AS n FROM chat_limits WHERE bucket NOT LIKE 'owner-auth:%'",
  ).first<{ n: number }>();
  assert.equal(after?.n, before?.n);
  const second = await handleChat(new Request("http://127.0.0.1/api/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: cookieJar(first),
      "CF-Connecting-IP": "203.0.113.92",
    },
    body: JSON.stringify({ messages: [{ role: "user", content: "Customer still limited" }] }),
  }), env(limitedDb, { CHAT_RATE_ANON_PER_HOUR: "1", CHAT_RATE_IP_PER_HOUR: "10" }), deps(limitedFetch));
  assert.equal(second.status, 429);
  assert.equal(calls > 0, true);
});

test("the one-tap script strips the fragment before it posts", () => {
  const source = readFileSync(new URL("../public/owner.js", import.meta.url), "utf8");
  assert.equal(source.includes("location.search"), false);
  assert.equal(source.includes("console."), false);
  const strip = source.indexOf("history.replaceState");
  const submit = source.indexOf("form.submit");
  assert.ok(strip > 0);
  assert.ok(submit > strip);
  assert.match(source, /form\.action = "\/api\/owner\/session"/);
});

test("the owner page does not reflect the query string", async () => {
  const { db } = openTestDb();
  const page = await handleOwnerPage(new Request(
    "http://oldcounsel.com/owner?denied=1%22%3E%3Cscript%3E",
  ), env(db), NOW);
  const html = await page.text();
  assert.equal(html.includes("<script>"), false);
  assert.equal(html.includes("denied="), false);
  assert.match(html, /name="token"/);
  assert.match(html, /\/owner\.js/);
  const signed = await signIn(db, TOKEN, "203.0.113.94");
  const home = await handleOwnerPage(new Request("https://oldcounsel.com/owner", {
    headers: { cookie: cookieJar(signed) },
  }), env(db), NOW);
  const signedHtml = await home.text();
  assert.match(signedHtml, /You're signed in/);
  assert.equal(signedHtml.includes(TOKEN), false);
  assert.equal(home.headers.get("referrer-policy"), "no-referrer");
});
