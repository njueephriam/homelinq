// ============================================================
// moti-pa — Moti's personal-assistant engine (PA-1 foundation).
//   POST {action:"tick"} + header x-moti-pa-key  (Supabase cron, every 15 min): send approved/automatic tasks that are due,
//        re-checking every safety rule at the moment of sending. Routines that prepare tasks are added in PA-2…PA-6.
//   POST {action:"test_task"} (engineer's login): prepares a test email to the engineer themself, to try the approve flow.
//   POST {action:"test_push"} (engineer's login): sends a test notification to each of their devices.
//   GET  ?stop=<customer contact token>: customer opts out of messages from that engineer.
// Safety: never chase paid/imported/cancelled invoices · quiet hours (UK time) · max per customer per day/week ·
//         customer "don't contact" · opt-out line in every customer email · everything logged to moti_activity.
// Secrets: RESEND_API_KEY
// ============================================================
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-moti-pa-key", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND = Deno.env.get("RESEND_API_KEY") || "";
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const esc = (s: string) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const page = (t: string, m: string) => new Response(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${t}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#F1F5F9;margin:0;padding:40px 16px"><div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;text-align:center"><h1 style="color:#0D9488;font-size:22px;margin:0 0 12px">Home<span style="font-weight:400">Linq</span></h1><h2 style="font-size:18px;color:#0F172A">${t}</h2><p style="color:#64748B;line-height:1.6">${m}</p></div></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8" } });

// ---- UK time helpers ----
export function ukNow(d = new Date()) {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }).formatToParts(d);
  const g = (t: string) => (p.find((x) => x.type === t) || { value: "" }).value;
  return { date: g("year") + "-" + g("month") + "-" + g("day"), hhmm: (g("hour") === "24" ? "00" : g("hour")) + ":" + g("minute"), dow: ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].indexOf(g("weekday")) };
}
const mins = (hhmm: string) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "")); return m ? Number(m[1]) * 60 + Number(m[2]) : -1; };
// Is a UK clock time inside quiet hours (which usually run over midnight, e.g. 20:00–08:00)?
export function inQuiet(hhmm: string, qs: string, qe: string): boolean {
  const t = mins(hhmm), a = mins(qs), b = mins(qe);
  if (t < 0 || a < 0 || b < 0 || a === b) return false;
  return a < b ? (t >= a && t < b) : (t >= a || t < b);
}
// Minutes from now until quiet hours end (used to postpone, never to drop)
export function minutesUntil(hhmmNow: string, target: string): number { const d = mins(target) - mins(hhmmNow); return d > 0 ? d : d + 1440; }

const DEFAULTS = { quiet_start: "20:00", quiet_end: "08:00", max_per_day: 1, max_per_week: 3 };

function emailHtml(engName: string, body: string, stopUrl: string, engEmail: string) {
  const paras = esc(body).split(/\n\s*\n/).map((p) => `<p style="margin:0 0 14px;color:#1E293B;font-size:15px;line-height:1.6">${p.replace(/\n/g, "<br>")}</p>`).join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#F1F5F9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<div style="max-width:600px;margin:24px auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
<div style="background:#0D9488;padding:20px;text-align:center;color:#fff;font-weight:800;font-size:18px">${esc(engName)}</div>
<div style="padding:24px">${paras}</div>
<div style="padding:16px 24px;border-top:1px solid #E2E8F0;color:#94A3B8;font-size:12px;text-align:center">Sent by ${esc(engName)} using HomeLinq Pro${engEmail ? " · reply to reach " + esc(engEmail) : ""}<br>${stopUrl ? `<a href="${stopUrl}" style="color:#64748B">Don't want these reminders? Stop them here</a>` : "Don't want these reminders? Just reply and say so."}</div>
</div></body></html>`;
}

async function resend(payload: any) {
  const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + RESEND }, body: JSON.stringify(payload) });
  if (r.ok) return { ok: true, error: null };
  const t = await r.json().catch(() => ({}));
  return { ok: false, error: String((t as any).message || r.status).slice(0, 300) };
}

// Re-check everything just before a task goes out. Returns {send:true} or {send:false, block?:reason, postpone_min?:n}
export async function safety(admin: any, t: any, set: any, now: { hhmm: string }) {
  if (t.kind === "customer_email") {
    if (!t.customer_email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t.customer_email)) return { send: false, block: "No valid email for this customer" };
    // customer said stop?
    let cust: any = null;
    if (t.engineer_customer_id) { const r = await admin.from("engineer_customers").select("id,do_not_contact,contact_token").eq("id", t.engineer_customer_id).maybeSingle(); cust = r.data; }
    if (!cust) { const r = await admin.from("engineer_customers").select("id,do_not_contact,contact_token").eq("engineer_id", t.engineer_id).ilike("email", t.customer_email).limit(1).maybeSingle(); cust = r.data; }
    if (cust && cust.do_not_contact) return { send: false, block: "Customer asked not to be contacted" };
    // the thing it's about must still need doing
    if (t.record_table === "invoices" && t.record_id) {
      const { data: inv } = await admin.from("invoices").select("status,import_batch_id,meta").eq("id", t.record_id).maybeSingle();
      if (!inv) return { send: false, block: "Invoice no longer exists" };
      if (inv.import_batch_id || (inv.meta && inv.meta.imported)) return { send: false, block: "Imported invoice — never chased" };
      if (["paid", "cancelled"].indexOf(String(inv.status)) !== -1) return { send: false, block: "Invoice is " + inv.status };
    }
    if (t.record_table === "jobs" && t.record_id && t.routine === "appointment_reminders") {
      const { data: j } = await admin.from("jobs").select("status").eq("id", t.record_id).maybeSingle();
      if (!j || j.status === "cancelled" || j.status === "completed") return { send: false, block: "Job is " + (j ? j.status : "gone") };
    }
    // quiet hours → postpone
    const qs = set.quiet_start || DEFAULTS.quiet_start, qe = set.quiet_end || DEFAULTS.quiet_end;
    if (inQuiet(now.hhmm, qs, qe)) return { send: false, postpone_min: minutesUntil(now.hhmm, qe) };
    // contact limits → postpone a day
    const since = (h: number) => new Date(Date.now() - h * 3600000).toISOString();
    const c24 = await admin.from("moti_tasks").select("id", { count: "exact", head: true }).eq("engineer_id", t.engineer_id).eq("status", "sent").ilike("customer_email", t.customer_email).gte("sent_at", since(24));
    if ((c24.count || 0) >= (set.max_per_day || DEFAULTS.max_per_day)) return { send: false, postpone_min: 24 * 60 };
    const c7 = await admin.from("moti_tasks").select("id", { count: "exact", head: true }).eq("engineer_id", t.engineer_id).eq("status", "sent").ilike("customer_email", t.customer_email).gte("sent_at", since(24 * 7));
    if ((c7.count || 0) >= (set.max_per_week || DEFAULTS.max_per_week)) return { send: false, postpone_min: 24 * 60 };
    return { send: true, contactToken: cust ? cust.contact_token : null };
  }
  return { send: true };
}

// ---- push notifications to the engineer's phone/computer ----
// Uses the same push keys as the Moti widget (project secrets VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY) so one phone subscription serves both.
let pushSource = "";
async function pushInit(admin: any) {
  if (pushSource) return pushSource !== "none";
  let pub = Deno.env.get("VAPID_PUBLIC_KEY") || "", priv = Deno.env.get("VAPID_PRIVATE_KEY") || "";
  pushSource = pub && priv ? "env" : "none";
  if (!(pub && priv)) { const { data } = await admin.rpc("moti_pa_push_keys"); if (data && data.pub && data.priv) { pub = data.pub; priv = data.priv; pushSource = "db"; } }
  if (pushSource === "none") return false;
  webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") || "mailto:hello@homelinq.co.uk", pub, priv);
  pushPub = pub; return true;
}
let pushPub = "";
export async function pushTo(admin: any, engineerId: string, msg: { title: string; body: string; url?: string; tag?: string }) {
  const out = { sent: 0, gone: 0, failed: 0 };
  if (!(await pushInit(admin))) return out;
  const { data: subs } = await admin.from("push_subscriptions").select("id,subscription").eq("engineer_id", engineerId);
  const payload = JSON.stringify({ title: msg.title, body: msg.body, url: msg.url || "app.html?view=today", tag: msg.tag || "moti-today", icon: "moti/icons/homelinq-icon-192.png" });
  for (const s of (subs || [])) {
    try {
      await webpush.sendNotification(s.subscription, payload, { TTL: 6 * 3600, urgency: "normal" });
      await admin.from("push_subscriptions").update({ updated_at: new Date().toISOString() }).eq("id", s.id); out.sent++;
    } catch (e: any) {
      const code = e && e.statusCode;
      if (code === 404 || code === 410) { await admin.from("push_subscriptions").delete().eq("id", s.id); out.gone++; }   // device unsubscribed / app removed
      else { console.error("push failed", code, String(e && e.body || e).slice(0, 200)); out.failed++; }
    }
  }
  return out;
}
// Tell each engineer once about new things waiting for their OK (not during their quiet hours — it waits for the morning)
async function notifyAwaiting(admin: any) {
  const now = ukNow();
  const { data: rows } = await admin.from("moti_tasks").select("id,engineer_id,title").eq("status", "awaiting").is("notified_at", null).limit(500);
  const by: Record<string, any[]> = {};
  for (const r of (rows || [])) (by[r.engineer_id] = by[r.engineer_id] || []).push(r);
  let told = 0;
  for (const eid of Object.keys(by)) {
    const { data: set } = await admin.from("moti_settings").select("quiet_start,quiet_end").eq("engineer_id", eid).maybeSingle();
    if (inQuiet(now.hhmm, (set && set.quiet_start) || DEFAULTS.quiet_start, (set && set.quiet_end) || DEFAULTS.quiet_end)) continue;
    const list = by[eid], n = list.length;
    const { count: total } = await admin.from("moti_tasks").select("id", { count: "exact", head: true }).eq("engineer_id", eid).eq("status", "awaiting");
    const t = total || n;
    await pushTo(admin, eid, { title: "Moti has " + t + " thing" + (t > 1 ? "s" : "") + " ready for your OK", body: n === 1 ? list[0].title : list[0].title + " and " + (n - 1) + " more", tag: "moti-today" });
    await admin.from("moti_tasks").update({ notified_at: new Date().toISOString() }).in("id", list.map((x) => x.id));
    told++;
  }
  return told;
}

async function sendDue(admin: any) {
  const nowIso = new Date().toISOString(), now = ukNow();
  const { data: due } = await admin.from("moti_tasks").select("*").eq("status", "scheduled").lte("send_after", nowIso).order("send_after").limit(40);
  const out = { sent: 0, blocked: 0, postponed: 0, failed: 0 };
  const setCache: Record<string, any> = {}, engCache: Record<string, any> = {};
  for (const t of (due || [])) {
    if (!setCache[t.engineer_id]) { const r = await admin.from("moti_settings").select("*").eq("engineer_id", t.engineer_id).maybeSingle(); setCache[t.engineer_id] = r.data || DEFAULTS; }
    if (!engCache[t.engineer_id]) { const r = await admin.from("engineers").select("full_name,business_name,email,status").eq("id", t.engineer_id).maybeSingle(); engCache[t.engineer_id] = r.data || {}; }
    const eng = engCache[t.engineer_id];
    if (eng.status !== "approved") { await admin.from("moti_tasks").update({ status: "blocked", blocked_reason: "Engineer account not approved" }).eq("id", t.id); out.blocked++; continue; }
    const s: any = await safety(admin, t, setCache[t.engineer_id], now);
    if (!s.send && s.postpone_min) { await admin.from("moti_tasks").update({ send_after: new Date(Date.now() + s.postpone_min * 60000).toISOString() }).eq("id", t.id); out.postponed++; continue; }
    if (!s.send) {
      await admin.from("moti_tasks").update({ status: "blocked", blocked_reason: s.block }).eq("id", t.id);
      await admin.from("moti_activity").insert({ engineer_id: t.engineer_id, kind: "failed", tool: "pa_" + t.routine, summary: ("Not sent: " + t.title + " — " + s.block).slice(0, 500), record_table: "moti_tasks", record_id: t.id, source: "chat" });
      out.blocked++; continue;
    }
    const engName = eng.business_name || eng.full_name || "Your engineer";
    const to = t.kind === "customer_email" ? t.customer_email : eng.email;
    if (!to) { await admin.from("moti_tasks").update({ status: "failed", error: "No email address" }).eq("id", t.id); out.failed++; continue; }
    const stopUrl = t.kind === "customer_email" && s.contactToken ? SUPABASE_URL + "/functions/v1/moti-pa?stop=" + s.contactToken : "";
    const payload: any = { from: String(engName).replace(/[<>"\r\n]/g, "").slice(0, 80) + " via HomeLinq <noreply@homelinq.co.uk>", to: [to], subject: String(t.subject || t.title).slice(0, 200),
      html: emailHtml(engName, t.body || "", t.kind === "customer_email" ? stopUrl : "", t.kind === "customer_email" ? eng.email : "") };
    if (eng.email && t.kind === "customer_email") payload.reply_to = eng.email;
    if (stopUrl) payload.headers = { "List-Unsubscribe": "<" + stopUrl + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
    const r = await resend(payload);
    if (r.ok) {
      await admin.from("moti_tasks").update({ status: "sent", sent_at: new Date().toISOString() }).eq("id", t.id);
      await admin.from("moti_activity").insert({ engineer_id: t.engineer_id, kind: "done", tool: "pa_" + t.routine, summary: ("Sent: " + t.title).slice(0, 500), record_table: t.record_table || "moti_tasks", record_id: t.record_id || t.id, source: "chat" });
      out.sent++;
    } else { await admin.from("moti_tasks").update({ status: "failed", error: r.error }).eq("id", t.id); out.failed++; }
  }
  return out;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const admin = createClient(SUPABASE_URL, SERVICE, { auth: { persistSession: false } });
  const url = new URL(req.url);
  try {
    // Customer opt-out link
    const stop = url.searchParams.get("stop");
    if (stop) {
      if (!/^[0-9a-f-]{36}$/i.test(stop)) return page("Link not recognised", "This link isn't valid.");
      if (req.method === "GET") {
        // Mail scanners open links automatically, so opening only shows a button; the button (or one-click unsubscribe) does it.
        return new Response(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stop reminders</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#F1F5F9;margin:0;padding:40px 16px"><div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;text-align:center"><h1 style="color:#0D9488;font-size:22px;margin:0 0 12px">Home<span style="font-weight:400">Linq</span></h1><h2 style="font-size:18px;color:#0F172A">Stop reminder emails?</h2><p style="color:#64748B;line-height:1.6">You'll no longer get reminders and follow-ups from this engineer.</p><form method="post"><button style="background:#0D9488;color:#fff;border:0;border-radius:8px;padding:12px 24px;font-size:15px;font-weight:700;cursor:pointer">Yes, stop them</button></form></div></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      const { data } = await admin.from("engineer_customers").update({ do_not_contact: true }).eq("contact_token", stop).select("id").maybeSingle();
      return data ? page("You won't get these reminders any more", "You've been taken off reminder and follow-up emails from this engineer. Emails about work you've booked, such as invoices, may still be sent.")
                  : page("Link not recognised", "We couldn't find that — it may already have been used.");
    }
    if (req.method !== "POST") return json({ error: "Use POST." }, 405);
    const body = await req.json().catch(() => ({}));

    if (body.action === "tick") {
      const key = req.headers.get("x-moti-pa-key") || "";
      const { data: ok } = await admin.rpc("moti_pa_key_ok", { p_key: key });
      if (!ok) return json({ error: "Not allowed." }, 403);
      if (!RESEND) return json({ error: "RESEND_API_KEY missing" }, 500);
      const sent = await sendDue(admin);
      // PA-2…PA-6 routines will prepare tasks here
      const notified = await notifyAwaiting(admin);
      await pushInit(admin);
      return json({ ok: true, at: ukNow(), ...sent, notified, push: pushSource, push_key: pushPub.slice(0, 12) });
    }

    // Engineer actions (signed in)
    const token = (req.headers.get("Authorization") || "").replace("Bearer ", "").trim();
    const sb = createClient(SUPABASE_URL, ANON, { global: { headers: { Authorization: "Bearer " + token } }, auth: { persistSession: false, autoRefreshToken: false } });
    const { data: ud } = await sb.auth.getUser();
    if (!ud?.user) return json({ error: "Your session has expired — please sign in again." }, 401);
    const { data: eng } = await admin.from("engineers").select("full_name,email,status").eq("id", ud.user.id).maybeSingle();
    if (!eng || eng.status !== "approved") return json({ error: "Moti's assistant is for approved HomeLinq Pro engineers." }, 403);

    if (body.action === "test_task") {
      const first = String(eng.full_name || "").split(" ")[0] || "there";
      const { error } = await admin.from("moti_tasks").insert({ engineer_id: ud.user.id, routine: "test", kind: "engineer_note", title: "Test: Moti's assistant is working",
        reason: "You asked for a test", subject: "Moti test — your assistant is set up",
        body: "Hi " + first + ",\n\nThis is a test from Moti. When you approve things in the Today screen, they're sent like this.\n\nNothing was sent to any customer.", status: "awaiting" });
      return json(error ? { error: error.message } : { ok: true });
    }
    if (body.action === "test_push") {
      const r = await pushTo(admin, ud.user.id, { title: "🔔 Moti notifications are on", body: "You'll get a nudge here when Moti has something ready for your OK.", tag: "moti-test" });
      return json({ ok: true, ...r });
    }
    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    console.error("moti-pa error:", e);
    return json({ error: "Something went wrong." }, 500);
  }
});
