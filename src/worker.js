// land-desk-engine — Cloudflare Worker for ccinvgroup.com (Chaudhari Investments LLC)
// Serves the website, takes seller-form submissions into D1 (table site_leads).
// Land Desk's sync agent reads new rows through the Cloudflare D1 API and marks them synced.
import INDEX from "./pages/index.html";
import PRIVACY from "./pages/privacy.html";
import TERMS from "./pages/terms.html";
import NOT_FOUND from "./pages/404.html";

const CANON = "ccinvgroup.com";
const REDIRECT_HOSTS = new Set(["www.ccinvgroup.com", "ccinvland.com", "www.ccinvland.com", "ccinvholdings.com", "www.ccinvholdings.com"]);
const PAGES = { "/": INDEX, "/index.html": INDEX, "/privacy": PRIVACY, "/terms": TERMS };

const FIELDS = {
  firstName: 80, lastName: 80, email: 160, phone: 40, mailAddr: 300, situs: 300, county: 80, state: 2,
  apn: 80, acres: 40, landType: 40, ownership: 80, timeline: 60, askingPrice: 60, taxes: 40, liens: 40,
  hoa: 40, access: 60, notes: 5000, heardFrom: 60, page: 300, submittedAt: 40,
};
const STATES = new Set("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" "));
const UTIL = new Set(["Water", "Sewer", "Septic possible", "Electric", "Not sure"]);
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]+\.[^@\s]{2,}$/;
const HOURLY_LIMIT = 5;
// Land Desk sync agent auth: SHA-256 of the admin key (the key itself is kept in Land Desk, not in code).
const ADMIN_KEY_SHA256 = "aac5403a46335dfa6f8e7dacd6c788dba1a07904fed1869e9eb18a247208f35d"; // rotated Dec 3 2026
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS site_leads (id TEXT PRIMARY KEY, created TEXT NOT NULL, email TEXT NOT NULL, phone TEXT, first_name TEXT, last_name TEXT, situs TEXT, county TEXT, state TEXT, apn TEXT, acres TEXT, data TEXT NOT NULL, ip_hash TEXT, ua TEXT, country TEXT, synced INTEGER NOT NULL DEFAULT 0, synced_at TEXT)",
  "CREATE INDEX IF NOT EXISTS idx_site_leads_created ON site_leads(created)",
  "CREATE INDEX IF NOT EXISTS idx_site_leads_ip ON site_leads(ip_hash, created)",
  "CREATE INDEX IF NOT EXISTS idx_site_leads_email ON site_leads(email, situs)",
  "CREATE INDEX IF NOT EXISTS idx_site_leads_synced ON site_leads(synced)",
  "CREATE TABLE IF NOT EXISTS reply_log (approval_id TEXT PRIMARY KEY, at TEXT NOT NULL, reply_to TEXT NOT NULL, to_email TEXT, eaccount TEXT, text TEXT, ok INTEGER NOT NULL DEFAULT 0, detail TEXT)",
  "CREATE TABLE IF NOT EXISTS optouts (email TEXT PRIMARY KEY, at TEXT NOT NULL, reason TEXT)",
  "CREATE TABLE IF NOT EXISTS verified (email TEXT PRIMARY KEY, status TEXT NOT NULL, catch_all INTEGER, at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS lead_adds (email TEXT NOT NULL, campaign TEXT NOT NULL, at TEXT NOT NULL, lead_id TEXT, PRIMARY KEY (email, campaign))",
  "CREATE TABLE IF NOT EXISTS actions_log (at TEXT NOT NULL, action TEXT NOT NULL, detail TEXT)",
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q)));
  schemaReady = true;
}
async function isAdmin(req) {
  const k = req.headers.get("x-admin-key") || "";
  return k.length > 20 && (await sha256(k)) === ADMIN_KEY_SHA256;
}
async function handleAdmin(req, env, path) {
  if (!(await isAdmin(req))) return json({ ok: false, error: "auth" }, 401);
  if (path === "/api/admin/leads" && req.method === "GET") {
    const all = new URL(req.url).searchParams.get("all") === "1";
    const rows = await env.DB.prepare(`SELECT id, created, data, country, synced FROM site_leads ${all ? "" : "WHERE synced=0"} ORDER BY created LIMIT 200`).all();
    return json({ ok: true, leads: rows.results.map((r) => ({ id: r.id, created: r.created, country: r.country, synced: r.synced, ...JSON.parse(r.data) })) });
  }
  if (path === "/api/admin/ack" && req.method === "POST") {
    const { ids } = await req.json().catch(() => ({}));
    if (!Array.isArray(ids) || !ids.length || ids.length > 200) return json({ ok: false, error: "ids" }, 400);
    const now = new Date().toISOString();
    await env.DB.batch(ids.map((id) => env.DB.prepare("UPDATE site_leads SET synced=1, synced_at=?1 WHERE id=?2").bind(now, String(id))));
    return json({ ok: true, acked: ids.length });
  }
  if (path === "/api/admin/delete" && req.method === "POST") {
    const { ids } = await req.json().catch(() => ({}));
    if (!Array.isArray(ids) || !ids.length || ids.length > 200) return json({ ok: false, error: "ids" }, 400);
    await env.DB.batch(ids.map((id) => env.DB.prepare("DELETE FROM site_leads WHERE id=?1").bind(String(id))));
    return json({ ok: true, deleted: ids.length });
  }
  if (path === "/api/admin/tf/status" && req.method === "GET") return tracerfyStatus(env);
  if (path === "/api/admin/tf/lookup" && req.method === "POST") return tracerfyLookup(env, req);
  if (path === "/api/admin/tf/dnc" && req.method === "POST") return tracerfyDncStart(env, req);
  if (path === "/api/admin/tf/dnc" && req.method === "GET") return tracerfyDncResult(env, new URL(req.url));
  if (path === "/api/admin/ix/replies" && req.method === "GET") return listReplies(env, new URL(req.url));
  if (path === "/api/admin/ix/verify" && req.method === "POST") return verifyEmails(env, req);
  if (path === "/api/admin/ix/verify" && req.method === "GET") return verifyStatus(env, new URL(req.url));
  if (path === "/api/admin/ix/pause" && req.method === "POST") return pauseCampaign(env, req);
  if (path === "/api/admin/ix/health" && req.method === "GET") return campaignHealth(env, new URL(req.url));
  if (path === "/api/admin/ix/adds" && req.method === "GET") { await ensureSchema(env); const since = new Date(Date.now() - 7 * 864e5).toISOString(); const a = await env.DB.prepare("SELECT campaign, COUNT(*) AS n FROM lead_adds WHERE at >= ?1 GROUP BY campaign").bind(since).all(); return json({ ok: true, last7days: a.results, weeklyCap: WEEKLY_LIVE_ADD_CAP }); }
  if (path === "/api/admin/tf/batch" && req.method === "POST") return tracerfyBatch(env, req);
  if (path === "/api/admin/tf/queue" && req.method === "GET") return tracerfyQueue(env, new URL(req.url));
  if (path === "/api/admin/ix/optouts" && req.method === "GET") { await ensureSchema(env); const o = await env.DB.prepare("SELECT email, at, reason FROM optouts ORDER BY at DESC LIMIT 500").all(); return json({ ok: true, optouts: o.results }); }
  if (path === "/api/admin/ix/optout" && req.method === "POST") return optOut(env, req);
  if (path === "/api/admin/ix/reply" && req.method === "POST") return sendReply(env, req);
  if (path === "/api/admin/ix/reply-status" && req.method === "GET") return json({ ok: true, sendingEnabled: env.REPLIES_ENABLED === "on" });
  if (path.startsWith("/api/admin/ix/") && req.method === "GET") return handleInstantly(env, path, req);
  if (path === "/api/admin/ix/campaigns/draft" && req.method === "POST") return createDraftCampaign(env, req);
  if (path === "/api/admin/ix/campaigns/draft-copy" && req.method === "POST") return updateDraftCopy(env, req);
  if (path === "/api/admin/ix/leads/add-to-draft" && req.method === "POST") return addLeadsToDraft(env, req);
  return json({ ok: false, error: "not_found" }, 404);
}

// ---- Instantly connector v2 (Nov 30 2026) ----
// Reads (GET) + draft-only writes. Replies: see "Reply agent connector" below (gated by REPLIES_ENABLED). Drafts: create a campaign as a draft, and replace the copy of a campaign that is still a draft. There is deliberately NO code that activates,
// resumes or sends a campaign, adds leads, or deletes anything. Launch stays a manual step Boss approves.
// The key lives only in the Cloudflare secret INSTANTLY_API_KEY and is never returned or logged.
const IX = "https://api.instantly.ai/api/v2";
async function ixGet(env, p) {
  const r = await fetch(IX + p, { method: "GET", headers: { authorization: "Bearer " + env.INSTANTLY_API_KEY } });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}
async function handleInstantly(env, path, req) {
  const keyPresent = typeof env.INSTANTLY_API_KEY === "string" && env.INSTANTLY_API_KEY.length > 10;
  if (!keyPresent) return json({ ok: false, keyPresent, readOnly: true, error: "INSTANTLY_API_KEY secret not set in Cloudflare" }, 200);
  if (path === "/api/admin/ix/status") {
    const a = await ixGet(env, "/accounts?limit=100");
    if (a.status !== 200) return json({ ok: false, keyPresent, readOnly: true, instantlyStatus: a.status, error: (a.body && (a.body.message || a.body.error)) || "instantly_error" }, 200);
    const items = Array.isArray(a.body.items) ? a.body.items : [];
    const accounts = items.map((x) => ({ email: x.email, status: x.status, warmupStatus: x.warmup_status, warmupScore: x.stat_warmup_score, dailyLimit: x.daily_limit, setupPending: x.setup_pending }));
    return json({ ok: true, keyPresent, readOnly: true, accounts });
  }
  if (path === "/api/admin/ix/campaign") {
    const id = new URL(req.url).searchParams.get("id") || "";
    if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "id" }, 400);
    const c = await ixGet(env, "/campaigns/" + id);
    return json({ ok: c.status === 200, readOnly: true, campaign: c.body }, 200);
  }
  if (path === "/api/admin/ix/emails") {
    const q = new URL(req.url).searchParams; const cid = q.get("campaign") || "";
    if (!/^[0-9a-f-]{36}$/i.test(cid)) return json({ ok: false, error: "campaign" }, 400);
    const e = await ixGet(env, "/emails?limit=100&campaign_id=" + cid);
    if (e.status !== 200) return json({ ok: false, instantlyStatus: e.status, error: e.body && e.body.message }, 200);
    const items = Array.isArray(e.body.items) ? e.body.items : [];
    return json({ ok: true, readOnly: true, emails: items.map((x) => ({ at: x.timestamp_email || x.timestamp_created, from: x.from_address_email || x.eaccount, to: x.to_address_email_list, subject: x.subject, step: x.step, type: x.ue_type, thread: x.thread_id, isReply: x.ue_type === 2 })) });
  }
  if (path === "/api/admin/ix/leads") {
    // Read-only: Instantly's lead listing uses POST /leads/list but changes nothing.
    const cid = new URL(req.url).searchParams.get("campaign") || "";
    if (!/^[0-9a-f-]{36}$/i.test(cid)) return json({ ok: false, error: "campaign" }, 400);
    const r = await fetch(IX + "/leads/list", { method: "POST", headers: { authorization: "Bearer " + env.INSTANTLY_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ campaign: cid, limit: 100 }) });
    const b = await r.json().catch(() => ({}));
    const items = Array.isArray(b.items) ? b.items : [];
    return json({ ok: r.status === 200, readOnly: true, leads: items.map((x) => ({ email: x.email, firstName: x.first_name, status: x.status, verification: x.verification_status, esp: x.esp_code, contacted: x.email_open_count, replies: x.email_reply_count, lastStep: x.last_step_from, interest: x.lt_interest_status, subsequence: x.subsequence_id })) });
  }
  if (path === "/api/admin/ix/campaigns") {
    const c = await ixGet(env, "/campaigns?limit=100");
    if (c.status !== 200) return json({ ok: false, readOnly: true, instantlyStatus: c.status }, 200);
    const items = Array.isArray(c.body.items) ? c.body.items : [];
    return json({ ok: true, readOnly: true, campaigns: items.map((x) => ({ id: x.id, name: x.name, status: x.status })) });
  }
  return json({ ok: false, error: "not_found" }, 404);
}
// Replace the email copy of a campaign that is STILL A DRAFT (status 0). Refuses anything that has ever launched.
async function updateDraftCopy(env, req) {
  if (!(typeof env.INSTANTLY_API_KEY === "string" && env.INSTANTLY_API_KEY.length > 10)) return json({ ok: false, error: "no_key" }, 200);
  const c = await req.json().catch(() => null);
  const id = c && c.id;
  if (!/^[0-9a-f-]{36}$/i.test(id || "")) return json({ ok: false, error: "id" }, 400);
  const cur = await ixGet(env, "/campaigns/" + id);
  if (cur.status !== 200) return json({ ok: false, error: "campaign_not_found" }, 200);
  if (cur.body.status !== 0) return json({ ok: false, error: "campaign is not a draft; copy changes after launch need Boss in the Instantly app" }, 200);
  const err = checkCopy(c.sequences);
  if (err) return json({ ok: false, error: err }, 400);
  const r = await fetch(IX + "/campaigns/" + id, { method: "PATCH", headers: { authorization: "Bearer " + env.INSTANTLY_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ sequences: c.sequences }) });
  const out = await r.json().catch(() => ({}));
  return json({ ok: r.status === 200, instantlyStatus: r.status, status: out.status, error: r.status === 200 ? undefined : out.message || "instantly_error" });
}
function checkCopy(sequences) {
  const steps = (((sequences || [])[0] || {}).steps) || [];
  if (!steps.length || steps.length > 10) return "steps";
  for (const st of steps) for (const v of st.variants || []) {
    const b = String(v.body || "");
    if (!b.includes("Chaudhari Investments LLC") || !b.includes("847 Jameson Ct E") || !/reply "no"/i.test(b)) return "every email needs the CAN-SPAM footer";
    if (/https?:\/\//i.test(b)) return "no links allowed";
  }
  return null;
}
// Add leads to a campaign that is STILL A DRAFT. Max 50 per call. Each lead needs a first name (no "there" fallback).
const VAR_KEYS = ["area", "acres", "county", "lotPlace", "list", "leadId"];
async function addLeadsToDraft(env, req) {
  if (!(typeof env.INSTANTLY_API_KEY === "string" && env.INSTANTLY_API_KEY.length > 10)) return json({ ok: false, error: "no_key" }, 200);
  const c = await req.json().catch(() => null);
  if (!c || !/^[0-9a-f-]{36}$/i.test(c.campaignId || "") || !Array.isArray(c.leads) || !c.leads.length || c.leads.length > 50) return json({ ok: false, error: "campaignId + 1-50 leads" }, 400);
  const cur = await ixGet(env, "/campaigns/" + c.campaignId);
  if (cur.status !== 200) return json({ ok: false, error: "campaign_not_found" }, 200);
  const live = cur.body.status !== 0;
  if (live && !LIVE_CAMPAIGNS.has(c.campaignId)) return json({ ok: false, error: "campaign is not a draft and not on the Boss-approved live list" }, 200);
  await ensureSchema(env);
  if (live) {
    const since = new Date(Date.now() - 7 * 864e5).toISOString();
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM lead_adds WHERE campaign=?1 AND at >= ?2").bind(c.campaignId, since).first();
    if ((n ? n.n : 0) + c.leads.length > WEEKLY_LIVE_ADD_CAP) return json({ ok: false, error: "weekly_cap", cap: WEEKLY_LIVE_ADD_CAP, used: n ? n.n : 0 }, 429);
  }
  const results = [];
  for (const l of c.leads) {
    const email = String(l.email || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(email) || !String(l.firstName || "").trim()) { results.push({ email, ok: false, error: "email/firstName" }); continue; }
    if (await env.DB.prepare("SELECT 1 FROM optouts WHERE email=?1").bind(email).first()) { results.push({ email, ok: false, error: "opted out" }); continue; }
    if (live) {
      const v = await env.DB.prepare("SELECT status, at FROM verified WHERE email=?1").bind(email).first();
      if (!v || v.status !== "verified" || Date.now() - Date.parse(v.at) > 30 * 864e5) { results.push({ email, ok: false, error: "not verified in the last 30 days" }); continue; }
      if (await env.DB.prepare("SELECT 1 FROM lead_adds WHERE email=?1").bind(email).first()) { results.push({ email, ok: false, error: "already added once" }); continue; }
    }
    const vars = {}; for (const k of VAR_KEYS) if (l[k] != null) vars[k] = String(l[k]);
    const r = await fetch(IX + "/leads", { method: "POST", headers: { authorization: "Bearer " + env.INSTANTLY_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ campaign: c.campaignId, email, first_name: String(l.firstName).trim(), last_name: String(l.lastName || "").trim(), custom_variables: vars, skip_if_in_workspace: true }) });
    const out = await r.json().catch(() => ({}));
    results.push({ email, ok: r.status === 200, id: out.id, error: r.status === 200 ? undefined : out.message || r.status });
    if (r.status === 200) await env.DB.prepare("INSERT OR IGNORE INTO lead_adds (email, campaign, at, lead_id) VALUES (?1,?2,?3,?4)").bind(email, c.campaignId, new Date().toISOString(), String(l.leadId || "")).run();
  }
  return json({ ok: results.every((x) => x.ok), live, results });
}
const SENDERS = new Set(["arjun@ccinvholdings.com", "parth@ccinvland.com"]);
async function createDraftCampaign(env, req) {
  if (!(typeof env.INSTANTLY_API_KEY === "string" && env.INSTANTLY_API_KEY.length > 10)) return json({ ok: false, error: "no_key" }, 200);
  const c = await req.json().catch(() => null);
  if (!c || typeof c.name !== "string" || !/^FL-[A-Za-z]+-[A-Za-z]+-v\d+(\.\d+)?$/.test(c.name)) return json({ ok: false, error: "name must look like FL-Marion-Regular-v3" }, 400);
  if (!Array.isArray(c.email_list) || !c.email_list.length || !c.email_list.every((e) => SENDERS.has(e))) return json({ ok: false, error: "senders must be parth@ccinvland.com / arjun@ccinvholdings.com only" }, 400);
  const copyErr = checkCopy(c.sequences);
  if (copyErr) return json({ ok: false, error: copyErr }, 400);
  // Safety settings are forced here no matter what the caller sent.
  const body = { ...c, open_tracking: false, link_tracking: false, text_only: true, first_email_text_only: true, stop_on_reply: true,
    stop_on_auto_reply: false, stop_for_company: false, allow_risky_contacts: false, disable_bounce_protect: false,
    insert_unsubscribe_header: true, daily_limit: Math.min(Number(c.daily_limit) || 10, 20), daily_max_leads: Math.min(Number(c.daily_max_leads) || 5, 10) };
  const r = await fetch(IX + "/campaigns", { method: "POST", headers: { authorization: "Bearer " + env.INSTANTLY_API_KEY, "content-type": "application/json" }, body: JSON.stringify(body) });
  const out = await r.json().catch(() => ({}));
  if (r.status !== 200) return json({ ok: false, instantlyStatus: r.status, error: out.message || out.error || "instantly_error", detail: out }, 200);
  return json({ ok: true, id: out.id, name: out.name, status: out.status, note: "Created as draft. Engine has no activate code." });
}

const SEC_HEADERS = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'",
};

const html = (body, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300", ...SEC_HEADERS } });
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...SEC_HEADERS } });
const text = (body, type = "text/plain") => new Response(body, { headers: { "content-type": type + "; charset=utf-8", "cache-control": "public, max-age=3600" } });

async function sha256(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function handleLead(req, env) {
  const origin = req.headers.get("origin");
  if (origin && !/^https:\/\/(www\.)?ccinvgroup\.com$/.test(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
    return json({ ok: false, error: "origin" }, 403);
  if (!(req.headers.get("content-type") || "").includes("application/json")) return json({ ok: false, error: "type" }, 415);
  const raw = await req.text();
  if (raw.length > 20000) return json({ ok: false, error: "too_large" }, 413);
  let d;
  try { d = JSON.parse(raw); } catch { return json({ ok: false, error: "json" }, 400); }
  if (!d || typeof d !== "object") return json({ ok: false, error: "json" }, 400);

  // Bots: honeypot filled, or submitted faster than a person could fill the form. Pretend success.
  if (d.website || (typeof d.ms === "number" && d.ms < 2500)) return json({ ok: true });

  const lead = {};
  for (const [k, max] of Object.entries(FIELDS)) {
    if (d[k] == null) continue;
    const v = String(d[k]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max);
    if (v) lead[k] = v;
  }
  lead.utilities = Array.isArray(d.utilities) ? d.utilities.filter((u) => UTIL.has(u)) : [];
  lead.consentEmail = d.consentEmail === true;
  lead.consentPhone = d.consentPhone === true && !!lead.phone;
  if (lead.state) lead.state = lead.state.toUpperCase();

  const missing = ["firstName", "lastName", "email", "situs", "county", "state"].filter((k) => !lead[k]);
  if (missing.length) return json({ ok: false, error: "missing", fields: missing }, 422);
  if (!EMAIL_RE.test(lead.email)) return json({ ok: false, error: "email" }, 422);
  if (!STATES.has(lead.state)) return json({ ok: false, error: "state" }, 422);
  if (!lead.consentEmail) return json({ ok: false, error: "consent" }, 422);
  lead.email = lead.email.toLowerCase();

  const ip = req.headers.get("cf-connecting-ip") || "0.0.0.0";
  const ipHash = (await sha256(ip + "|" + (env.IP_SALT || "ccinv-land-desk"))).slice(0, 32);
  const now = new Date();
  const hourAgo = new Date(now - 3600e3).toISOString();
  const dayAgo = new Date(now - 86400e3).toISOString();

  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM site_leads WHERE ip_hash=?1 AND created>?2").bind(ipHash, hourAgo).first();
  if (recent && recent.n >= HOURLY_LIMIT) return json({ ok: false, error: "rate" }, 429);

  // Same person, same property, within a day: treat as a duplicate, don't store twice.
  const dup = await env.DB.prepare("SELECT id FROM site_leads WHERE email=?1 AND situs=?2 AND created>?3 LIMIT 1").bind(lead.email, lead.situs, dayAgo).first();
  if (dup) return json({ ok: true, id: dup.id, duplicate: true });

  const id = "web_" + now.toISOString().replace(/\D/g, "").slice(0, 14) + "_" + crypto.randomUUID().slice(0, 8);
  await env.DB.prepare(
    "INSERT INTO site_leads (id, created, email, phone, first_name, last_name, situs, county, state, apn, acres, data, ip_hash, ua, country) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)"
  ).bind(
    id, now.toISOString(), lead.email, lead.phone || null, lead.firstName, lead.lastName, lead.situs, lead.county, lead.state,
    lead.apn || null, lead.acres || null, JSON.stringify(lead), ipHash, (req.headers.get("user-agent") || "").slice(0, 300),
    (req.cf && req.cf.country) || null
  ).run();
  return json({ ok: true, id });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const host = url.hostname.toLowerCase();
    if (REDIRECT_HOSTS.has(host)) return Response.redirect(`https://${CANON}${url.pathname}${url.search}`, 301);

    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (path.startsWith("/api/")) {
      try { await ensureSchema(env); } catch (e) { console.error("schema_error", e && e.message); }
    }
    if (path.startsWith("/api/admin/")) {
      try { return await handleAdmin(req, env, path); }
      catch (e) { console.error("admin_error", e && e.message); return json({ ok: false, error: "server" }, 500); }
    }
    if (path === "/api/lead") {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { allow: "POST" } });
      if (req.method !== "POST") return json({ ok: false, error: "method" }, 405);
      try { return await handleLead(req, env); }
      catch (e) { console.error("lead_error", e && e.message); return json({ ok: false, error: "server" }, 500); }
    }
    if (path === "/api/health") {
      let db = false;
      try { db = !!(await env.DB.prepare("SELECT 1 AS ok").first()); } catch {}
      return json({ ok: db, db, time: new Date().toISOString() }, db ? 200 : 503);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return json({ ok: false, error: "method" }, 405);
    if (path === "/robots.txt") return text(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: https://${CANON}/sitemap.xml\n`);
    if (path === "/sitemap.xml")
      return text(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
          ["/", "/privacy", "/terms"].map((p) => `  <url><loc>https://${CANON}${p}</loc></url>`).join("\n") + "\n</urlset>\n",
        "application/xml"
      );
    if (path === "/privacy.html" || path === "/terms.html") return Response.redirect(`https://${CANON}${path.replace(".html", "")}`, 301);
    const page = PAGES[path];
    return page ? html(page) : html(NOT_FOUND, 404);
  },
};

// Tracerfy — read-only status. Key lives only in Cloudflare secret TRACERFY_API_KEY; never returned or logged.
async function tracerfyStatus(env) {
  const k = env.TRACERFY_API_KEY;
  const keyPresent = typeof k === "string" && k.length > 10;
  if (!keyPresent) return json({ ok: false, keyPresent, error: "TRACERFY_API_KEY secret not set in Cloudflare" }, 200);
  const r = await fetch("https://tracerfy.com/v2/api/analytics/usage/", { headers: { authorization: "Bearer " + k } });
  let b = null; try { b = await r.json(); } catch (e) {}
  return json({ ok: r.ok, keyPresent, httpStatus: r.status, credits: b && b.balance ? b.balance.credits : null, creditsUsed: b && b.totals ? b.totals.credits_used : null }, 200);
}

// Tracerfy owner lookup at the owner's MAILING address (find_owner false + deed name). 5 credits per hit, 0 per miss.
// Hard cap 20 records per call. Returns only what calling/emailing needs: no DOB, no age.
const TF = "https://tracerfy.com";
function tfKey(env) { const k = env.TRACERFY_API_KEY; return typeof k === "string" && k.length > 10 ? k : null; }
async function tracerfyLookup(env, req) {
  const k = tfKey(env); if (!k) return json({ ok: false, error: "no_key" }, 200);
  const { records } = await req.json().catch(() => ({}));
  if (!Array.isArray(records) || !records.length || records.length > 20) return json({ ok: false, error: "records 1-20" }, 400);
  const out = [];
  for (const x of records) {
    if (!x.address || !x.city || !x.state || !x.first_name || !x.last_name) { out.push({ leadId: x.leadId, error: "missing fields" }); continue; }
    const body = { address: x.address, city: x.city, state: x.state, zip: x.zip || "", find_owner: false, first_name: x.first_name, last_name: x.last_name };
    const r = await fetch(TF + "/v1/api/trace/lookup/", { method: "POST", headers: { authorization: "Bearer " + k, "content-type": "application/json" }, body: JSON.stringify(body) });
    let b = null; try { b = await r.json(); } catch (e) {}
    if (!r.ok || !b) { out.push({ leadId: x.leadId, error: "http " + r.status }); continue; }
    out.push({ leadId: x.leadId, hit: !!b.hit, credits: b.credits_deducted || 0,
      persons: (b.persons || []).slice(0, 3).map(p => ({ first: p.first_name, last: p.last_name, full: p.full_name, deceased: !!p.deceased, owner: !!p.property_owner, litigator: !!p.litigator,
        mail: p.mailing_address || null,
        phones: (p.phones || []).map(f => ({ n: f.number, type: f.type, dnc: !!f.dnc, tcpa: !!f.tcpa, rank: f.rank })),
        emails: (p.emails || []).map(e => ({ e: e.email, rank: e.rank })) })) });
  }
  return json({ ok: true, results: out });
}
// DNC scrub v2: national + state DNC + litigator. 1 credit per phone. Max 200 phones per call.
async function tracerfyDncStart(env, req) {
  const k = tfKey(env); if (!k) return json({ ok: false, error: "no_key" }, 200);
  const { phones } = await req.json().catch(() => ({}));
  if (!Array.isArray(phones) || !phones.length || phones.length > 200) return json({ ok: false, error: "phones 1-200" }, 400);
  const r = await fetch(TF + "/v2/api/dnc/scrub/", { method: "POST", headers: { authorization: "Bearer " + k, "content-type": "application/json" }, body: JSON.stringify({ phones: phones.map(String) }) });
  let b = null; try { b = await r.json(); } catch (e) {}
  return json({ ok: r.ok, httpStatus: r.status, queueId: b && b.dnc_queue_id, phones: b && b.phones_to_check, raw: r.ok ? undefined : b }, 200);
}
async function tracerfyDncResult(env, url) {
  const k = tfKey(env); if (!k) return json({ ok: false, error: "no_key" }, 200);
  const id = (url.searchParams.get("id") || "").replace(/[^0-9]/g, ""); if (!id) return json({ ok: false, error: "id" }, 400);
  const r = await fetch(TF + "/v2/api/dnc/queue/" + id, { headers: { authorization: "Bearer " + k } });
  let b = null; try { b = await r.json(); } catch (e) {}
  if (!b || !b.download_url) return json({ ok: r.ok, pending: true, status: b && b.status }, 200);
  const c = await fetch(b.download_url); const t = await c.text();
  const [h, ...rows] = t.trim().split(/\r?\n/); const cols = h.split(",").map(s => s.trim());
  return json({ ok: true, pending: false, checked: b.phones_checked, clean: b.phones_clean, credits: b.credits_deducted,
    rows: rows.map(l => { const v = l.split(","); const o = {}; cols.forEach((c2, i) => o[c2] = (v[i] || "").trim()); return o; }) });
}

// ---- Reply agent connector (Dec 3 2026) ----
// Reads replies; sends ONE reply to ONE received email, only when Boss has turned sending on (Cloudflare variable REPLIES_ENABLED = "on")
// and the agent passes the id of a Land Desk approval. Every reply is text-only, no links, no money, CAN-SPAM footer added here.
const SENDER_NAMES = { "arjun@ccinvholdings.com": "Arjun Chaudhari", "parth@ccinvland.com": "Parth Chaudhari" };
const REPLY_FOOTER = "\n\n--\nChaudhari Investments LLC · 847 Jameson Ct E, Carol Stream, IL 60188\nNot interested? Reply \"no\" and I won't email you again.";
const MAX_REPLIES_PER_DAY = 30;
function emailText(x) {
  const b = x.body || {};
  let t = typeof b === "string" ? b : (b.text || "");
  if (!t && b.html) t = String(b.html).replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
  if (!t) t = x.content_preview || "";
  return String(t).slice(0, 4000);
}
// Only what the seller wrote this time: cut the quoted history ("On ... wrote:", "> ..." lines, "-----Original Message-----", "From: ... Sent:").
function latestPart(t) {
  const lines = String(t).split(/\r?\n/); const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*>/.test(l)) break;
    if (/^\s*On .+(wrote:)?\s*$/i.test(l) && /wrote:\s*$/i.test(l + " " + (lines[i + 1] || ""))) break;
    if (/^\s*-{2,}\s*Original Message\s*-{2,}/i.test(l) || /^\s*From:\s.+/i.test(l) && /^\s*(Sent|Date):/i.test(lines[i + 1] || "")) break;
    out.push(l);
  }
  return out.join("\n").trim().slice(0, 2000);
}
async function listReplies(env, url) {
  if (!(typeof env.INSTANTLY_API_KEY === "string" && env.INSTANTLY_API_KEY.length > 10)) return json({ ok: false, error: "no_key" }, 200);
  const since = Date.parse(url.searchParams.get("since") || "") || 0;
  let e = await ixGet(env, "/emails?limit=100&email_type=received");
  if (e.status !== 200) e = await ixGet(env, "/emails?limit=100");
  if (e.status !== 200) return json({ ok: false, instantlyStatus: e.status, error: e.body && e.body.message }, 200);
  const items = (Array.isArray(e.body.items) ? e.body.items : []).filter((x) => x.ue_type === 2);
  const out = items.map((x) => ({ id: x.id, at: x.timestamp_email || x.timestamp_created, from: x.from_address_email, eaccount: x.eaccount, subject: x.subject,
    thread: x.thread_id, campaign: x.campaign_id, step: x.step, lead: x.lead, autoReply: !!x.is_auto_reply, latest: latestPart(emailText(x)), text: emailText(x) }))
    .filter((x) => !since || Date.parse(x.at) > since).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return json({ ok: true, readOnly: true, replies: out });
}
async function optOut(env, req) {
  await ensureSchema(env);
  const c = await req.json().catch(() => null);
  const email = String((c && c.email) || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(email)) return json({ ok: false, error: "email" }, 400);
  await env.DB.prepare("INSERT OR IGNORE INTO optouts (email, at, reason) VALUES (?1, ?2, ?3)").bind(email, new Date().toISOString(), String((c && c.reason) || "").slice(0, 200)).run();
  let blocked = false, detail;
  if (typeof env.INSTANTLY_API_KEY === "string" && env.INSTANTLY_API_KEY.length > 10) {
    const r = await fetch(IX + "/block-lists-entries", { method: "POST", headers: { authorization: "Bearer " + env.INSTANTLY_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ bl_value: email }) });
    const b = await r.json().catch(() => ({}));
    blocked = r.status === 200 || /exist/i.test(String(b.message || ""));
    if (!blocked) detail = b.message || r.status;
  }
  return json({ ok: true, email, suppressed: true, instantlyBlocked: blocked, detail });
}
function checkReplyText(t) {
  if (!t || t.length < 2 || t.length > 1200) return "text must be 2-1200 characters";
  if (/https?:\/\/|www\.|\.com\b/i.test(t)) return "no links";
  if (/\$|\bdollars?\b|\b\d+(\.\d+)?\s?k\b|\b\d{1,3}(,\d{3})+\b/i.test(t)) return "no money amounts in emails (Boss rule)";
  if (/\bguarantee|\bpromise\b|\bwill close by\b/i.test(t)) return "no guarantees or promises";
  return null;
}
async function sendReply(env, req) {
  await ensureSchema(env);
  if (env.REPLIES_ENABLED !== "on") return json({ ok: false, error: "sending_disabled", note: "Boss turns replies on with the Cloudflare variable REPLIES_ENABLED=on" }, 403);
  if (!(typeof env.INSTANTLY_API_KEY === "string" && env.INSTANTLY_API_KEY.length > 10)) return json({ ok: false, error: "no_key" }, 200);
  const c = await req.json().catch(() => null);
  const approvalId = String((c && c.approvalId) || "");
  const replyTo = String((c && c.replyToId) || "");
  const text = String((c && c.text) || "").trim();
  if (!/^[A-Za-z0-9_\-]{6,80}$/.test(approvalId)) return json({ ok: false, error: "approvalId" }, 400);
  if (!/^[0-9a-f-]{36}$/i.test(replyTo)) return json({ ok: false, error: "replyToId" }, 400);
  const bad = checkReplyText(text); if (bad) return json({ ok: false, error: bad }, 400);
  const done = await env.DB.prepare("SELECT ok FROM reply_log WHERE approval_id=?1").bind(approvalId).first();
  if (done) return json({ ok: false, error: "already_sent", alreadyOk: !!done.ok }, 409);
  const today = new Date().toISOString().slice(0, 10);
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM reply_log WHERE ok=1 AND at >= ?1").bind(today).first();
  if (n && n.n >= MAX_REPLIES_PER_DAY) return json({ ok: false, error: "daily_cap" }, 429);
  const o = await ixGet(env, "/emails/" + replyTo);
  if (o.status !== 200) return json({ ok: false, error: "original_not_found" }, 200);
  const orig = o.body;
  if (orig.ue_type !== 2) return json({ ok: false, error: "can only answer a reply the seller sent us" }, 400);
  const eaccount = orig.eaccount;
  if (!SENDER_NAMES[eaccount]) return json({ ok: false, error: "inbox not allowed" }, 400);
  const to = String(orig.from_address_email || "").toLowerCase();
  const opted = await env.DB.prepare("SELECT email FROM optouts WHERE email=?1").bind(to).first();
  if (opted) return json({ ok: false, error: "recipient opted out" }, 400);
  const body = text + "\n\n" + SENDER_NAMES[eaccount] + "\nChaudhari Investments" + REPLY_FOOTER;
  const subject = "Re: " + String(orig.subject || "").replace(/^(re:\s*)+/i, "");
  const r = await fetch(IX + "/emails/reply", { method: "POST", headers: { authorization: "Bearer " + env.INSTANTLY_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ eaccount, reply_to_uuid: replyTo, subject, body: { text: body } }) });
  const b = await r.json().catch(() => ({}));
  const ok = r.status === 200;
  await env.DB.prepare("INSERT INTO reply_log (approval_id, at, reply_to, to_email, eaccount, text, ok, detail) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)")
    .bind(approvalId, new Date().toISOString(), replyTo, to, eaccount, body, ok ? 1 : 0, ok ? null : String(b.message || r.status)).run();
  return json({ ok, to, eaccount, subject, instantlyStatus: r.status, error: ok ? undefined : b.message || "instantly_error" });
}

// ---- Automation connector (Dec 4 2026, Boss OK) ----
// Leads may be added to a RUNNING campaign only if it is on this list, only verified emails, max 150 a week, each email once ever.
const LIVE_CAMPAIGNS = new Set(["fc2a63b9-d7d8-4ee5-8981-57c93cff442d"]); // FL-Marion-Regular-v3
const WEEKLY_LIVE_ADD_CAP = 150;
async function logAction(env, action, detail) { try { await env.DB.prepare("INSERT INTO actions_log (at, action, detail) VALUES (?1,?2,?3)").bind(new Date().toISOString(), action, String(detail).slice(0, 500)).run(); } catch (e) {} }
async function verifyEmails(env, req) {
  await ensureSchema(env);
  if (!(typeof env.INSTANTLY_API_KEY === "string" && env.INSTANTLY_API_KEY.length > 10)) return json({ ok: false, error: "no_key" }, 200);
  const c = await req.json().catch(() => null);
  const emails = (c && Array.isArray(c.emails) ? c.emails : []).map((e) => String(e).trim().toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(e));
  if (!emails.length || emails.length > 50) return json({ ok: false, error: "emails 1-50" }, 400);
  const out = [];
  for (const email of emails) {
    const have = await env.DB.prepare("SELECT status, at FROM verified WHERE email=?1").bind(email).first();
    if (have && have.status !== "pending" && Date.now() - Date.parse(have.at) < 30 * 864e5) { out.push({ email, status: have.status, cached: true }); continue; }
    const r = await fetch(IX + "/email-verification", { method: "POST", headers: { authorization: "Bearer " + env.INSTANTLY_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ email }) });
    const b = await r.json().catch(() => ({}));
    const status = String(b.verification_status || (r.status === 200 ? "unknown" : "error"));
    if (r.status === 200) await env.DB.prepare("INSERT OR REPLACE INTO verified (email, status, catch_all, at) VALUES (?1,?2,?3,?4)").bind(email, status, b.catch_all ? 1 : 0, new Date().toISOString()).run();
    out.push({ email, status, catchAll: !!b.catch_all, httpStatus: r.status, error: r.status === 200 ? undefined : b.message });
  }
  return json({ ok: true, results: out });
}
async function verifyStatus(env, url) {
  await ensureSchema(env);
  const email = String(url.searchParams.get("email") || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(email)) return json({ ok: false, error: "email" }, 400);
  const r = await ixGet(env, "/email-verification/" + encodeURIComponent(email));
  const status = String((r.body && r.body.verification_status) || "unknown");
  if (r.status === 200) await env.DB.prepare("INSERT OR REPLACE INTO verified (email, status, catch_all, at) VALUES (?1,?2,?3,?4)").bind(email, status, r.body.catch_all ? 1 : 0, new Date().toISOString()).run();
  return json({ ok: r.status === 200, email, status, catchAll: !!(r.body && r.body.catch_all) });
}
// Pause only (never resume/activate). Used by Watchdog when bounces or complaints spike.
async function pauseCampaign(env, req) {
  await ensureSchema(env);
  const c = await req.json().catch(() => null);
  const id = String((c && c.campaignId) || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "campaignId" }, 400);
  const r = await fetch(IX + "/campaigns/" + id + "/pause", { method: "POST", headers: { authorization: "Bearer " + env.INSTANTLY_API_KEY } });
  const b = await r.json().catch(() => ({}));
  await logAction(env, "pause", id + " " + String((c && c.reason) || "") + " -> " + r.status);
  return json({ ok: r.status === 200, campaignId: id, status: b.status, instantlyStatus: r.status, error: r.status === 200 ? undefined : b.message });
}
async function campaignHealth(env, url) {
  const id = String(url.searchParams.get("campaign") || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "campaign" }, 400);
  const a = await ixGet(env, "/campaigns/analytics?id=" + id);
  const row = Array.isArray(a.body) ? a.body[0] : (a.body && a.body.items ? a.body.items[0] : a.body);
  if (a.status !== 200 || !row) return json({ ok: false, instantlyStatus: a.status, error: a.body && a.body.message }, 200);
  const sent = row.emails_sent_count || 0, bounced = row.bounced_count || 0, unsub = row.unsubscribed_count || 0, replies = row.reply_count || 0;
  return json({ ok: true, campaign: id, status: row.campaign_status, sent, bounced, unsubscribed: unsub, replies, leads: row.leads_count, contacted: row.contacted_count, completed: row.completed_count,
    bounceRate: sent ? +(bounced / sent * 100).toFixed(2) : 0, unsubRate: sent ? +(unsub / sent * 100).toFixed(2) : 0, replyRate: sent ? +(replies / sent * 100).toFixed(2) : 0 });
}
// Tracerfy batch (normal trace, 1 credit per lead). Max 300 records. Joined back by mail address + last name.
async function tracerfyBatch(env, req) {
  const k = tfKey(env); if (!k) return json({ ok: false, error: "no_key" }, 200);
  const c = await req.json().catch(() => null);
  const recs = c && Array.isArray(c.records) ? c.records : [];
  if (!recs.length || recs.length > 300) return json({ ok: false, error: "records 1-300" }, 400);
  const rows = recs.filter((x) => x.address && x.city && x.state && x.first_name && x.last_name).map((x) => ({ address: x.address, city: x.city, state: x.state, zip: x.zip || "", first_name: x.first_name, last_name: x.last_name,
    mail_address: x.address, mail_city: x.city, mail_state: x.state, mail_zip: x.zip || "" }));
  const fd = new FormData();
  fd.append("json_data", JSON.stringify(rows));
  for (const [f, v] of [["address_column", "address"], ["city_column", "city"], ["state_column", "state"], ["zip_column", "zip"], ["first_name_column", "first_name"], ["last_name_column", "last_name"],
    ["mail_address_column", "mail_address"], ["mail_city_column", "mail_city"], ["mail_state_column", "mail_state"], ["mailing_zip_column", "mail_zip"], ["trace_type", "normal"]]) fd.append(f, v);
  const r = await fetch(TF + "/v1/api/trace/", { method: "POST", headers: { authorization: "Bearer " + k }, body: fd });
  const b = await r.json().catch(() => ({}));
  return json({ ok: r.ok, httpStatus: r.status, queueId: b.queue_id, rows: rows.length, wait: b.estimated_wait_seconds, error: r.ok ? undefined : b });
}
async function tracerfyQueue(env, url) {
  const k = tfKey(env); if (!k) return json({ ok: false, error: "no_key" }, 200);
  const id = String(url.searchParams.get("id") || "").replace(/[^0-9]/g, ""); if (!id) return json({ ok: false, error: "id" }, 400);
  const q = await fetch(TF + "/v1/api/queues/", { headers: { authorization: "Bearer " + k } });
  const ql = await q.json().catch(() => []);
  const me = (Array.isArray(ql) ? ql : []).find((x) => String(x.id) === id);
  if (me && me.pending) return json({ ok: true, pending: true });
  const r = await fetch(TF + "/v1/api/queue/" + id, { headers: { authorization: "Bearer " + k } });
  const b = await r.json().catch(() => null);
  if (!Array.isArray(b)) return json({ ok: false, httpStatus: r.status, pending: !me, raw: b && typeof b === "object" ? b : undefined }, 200);
  const pick = (x, pre, n) => Array.from({ length: n }, (_, i) => x[pre + (i + 1)]).filter(Boolean);
  return json({ ok: true, pending: false, credits: me && me.credits_deducted, rows: b.map((x) => ({ first: x.first_name, last: x.last_name, mail: x.mail_address, city: x.mail_city || x.city, state: x.mail_state || x.state,
    primary: x.primary_phone, primaryType: x.primary_phone_type, mobiles: pick(x, "mobile_", 5), landlines: pick(x, "landline_", 3), emails: pick(x, "email_", 5) })) });
}
