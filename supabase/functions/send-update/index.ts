// ============================================================
// send-update — "What's new" emails from HomeLinq to engineers.
// POST (admin only): { action: "test" | "send", update_id }  — test goes to the admin; send goes to every approved
//   engineer who hasn't opted out, once each (recorded in product_update_sends, so re-running only sends to those missed).
// GET ?unsub=<token>: one-click unsubscribe from product update emails (job/invoice emails unaffected).
// Secrets: RESEND_API_KEY
// ============================================================
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const ADMIN_EMAIL = "njueephriam8@gmail.com";
const FROM = "HomeLinq <noreply@homelinq.co.uk>";
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const page = (title: string, msg: string) => new Response(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#F1F5F9;margin:0;padding:40px 16px"><div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;text-align:center"><h1 style="color:#0D9488;font-size:22px;margin:0 0 12px">Home<span style="font-weight:400">Linq</span></h1><h2 style="font-size:18px;color:#0F172A">${title}</h2><p style="color:#64748B;line-height:1.6">${msg}</p></div></body></html>`, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });

const esc = (s: string) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Simple text → email HTML: blank line = paragraph, "- " lines = bullet list, **bold**. Same rules as the admin preview.
export function renderBody(body: string): string {
  const inline = (t: string) => esc(t).replace(/\*\*(.+?)\*\*/g, '<strong style="color:#0F172A">$1</strong>');
  const out: string[] = [];
  for (const block of String(body || "").replace(/\r/g, "").split(/\n\s*\n/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (lines.every((l) => /^[-•]\s+/.test(l))) {
      out.push('<ul style="padding-left:20px;margin:0 0 16px">' + lines.map((l) => '<li style="margin:0 0 10px;color:#1E293B;font-size:15px;line-height:1.6">' + inline(l.replace(/^[-•]\s+/, "")) + "</li>").join("") + "</ul>");
    } else {
      out.push('<p style="margin:0 0 16px;color:#1E293B;font-size:15px;line-height:1.6">' + lines.map(inline).join("<br>") + "</p>");
    }
  }
  return out.join("");
}
export function emailHtml(firstName: string, body: string, unsubUrl: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#F1F5F9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<div style="max-width:600px;margin:24px auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
<div style="background:#0D9488;padding:24px;text-align:center"><h1 style="color:#fff;margin:0;font-size:24px">Home<span style="font-weight:400">Linq</span> Pro</h1><div style="color:#CCFBF1;font-size:13px;margin-top:4px">What's new</div></div>
<div style="padding:28px 24px">
<p style="margin:0 0 16px;color:#1E293B;font-size:15px">Hi ${esc(firstName || "there")},</p>
${renderBody(body)}
<div style="text-align:center;margin:24px 0 8px"><a href="https://homelinq.co.uk/app.html" style="display:inline-block;background:#0D9488;color:#fff;font-weight:700;font-size:14px;padding:12px 26px;border-radius:8px;text-decoration:none">Open HomeLinq Pro &rarr;</a></div>
<p style="margin:16px 0 0;color:#1E293B;font-size:15px">The HomeLinq team</p>
</div>
<div style="padding:20px 24px;text-align:center;color:#94A3B8;font-size:12px;border-top:1px solid #E2E8F0">
<p style="margin:0 0 8px">HomeLinq — a trading name of Infinite Life Records Ltd</p>
<p style="margin:0">You're getting this because you have a HomeLinq Pro engineer account. ${unsubUrl ? `<a href="${unsubUrl}" style="color:#64748B">Unsubscribe from product update emails</a> (job and invoice emails are not affected).` : ""}</p>
</div></div></body></html>`;
}

async function sendOne(to: string, subject: string, html: string, replyTo: string | null, unsubUrl: string) {
  const payload: any = { from: FROM, to: [to], subject, html };
  if (replyTo) payload.reply_to = replyTo;
  if (unsubUrl) payload.headers = { "List-Unsubscribe": "<" + unsubUrl + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
  const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + RESEND_API_KEY }, body: JSON.stringify(payload) });
  if (r.ok) return { ok: true, error: null };
  const t = await r.json().catch(() => ({}));
  return { ok: false, error: String((t && (t as any).message) || r.status).slice(0, 300) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const admin = createClient(SUPABASE_URL, SERVICE, { auth: { persistSession: false } });
  const url = new URL(req.url);
  try {
    // One-click unsubscribe (link in the email, or the List-Unsubscribe POST from mail apps)
    const unsub = url.searchParams.get("unsub");
    if (unsub) {
      if (!/^[0-9a-f-]{36}$/i.test(unsub)) return page("Link not recognised", "This unsubscribe link isn't valid. You can turn update emails off in HomeLinq Pro → Settings.");
      const { data } = await admin.rpc("unsubscribe_product_emails", { p_token: unsub });
      if (req.method === "POST") return new Response("ok", { headers: CORS });
      return data ? page("You're unsubscribed", "You won't get HomeLinq product update emails any more. Emails about your jobs, invoices and account are not affected. You can turn updates back on in HomeLinq Pro → Settings.")
                  : page("Link not recognised", "We couldn't find that subscription. You can turn update emails off in HomeLinq Pro → Settings.");
    }
    if (req.method !== "POST") return json({ error: "Use POST." }, 405);
    if (!RESEND_API_KEY) return json({ error: "Email sending isn't configured (RESEND_API_KEY)." }, 500);

    // Admin only
    const token = (req.headers.get("Authorization") || "").replace("Bearer ", "").trim();
    const sb = createClient(SUPABASE_URL, ANON, { global: { headers: { Authorization: "Bearer " + token } }, auth: { persistSession: false, autoRefreshToken: false } });
    const { data: ud } = await sb.auth.getUser();
    if (!ud?.user || String(ud.user.email || "").toLowerCase() !== ADMIN_EMAIL) return json({ error: "Admin only." }, 403);

    const body = await req.json().catch(() => ({}));
    const { data: up, error: ue } = await admin.from("product_updates").select("*").eq("id", String(body.update_id || "")).maybeSingle();
    if (ue || !up) return json({ error: "Update not found." }, 404);
    const base = SUPABASE_URL + "/functions/v1/send-update?unsub=";

    if (body.action === "test") {
      const { data: me } = await admin.from("engineers").select("full_name,email_token").eq("id", ud.user.id).maybeSingle();
      const first = String((me && me.full_name) || "Ephriam").split(" ")[0];
      const unsubUrl = me && me.email_token ? base + me.email_token : "";
      const r = await sendOne(ud.user.email!, "[TEST] " + up.subject, emailHtml(first, up.body, unsubUrl), up.reply_to, unsubUrl);
      if (r.ok) await admin.from("product_updates").update({ test_sent_at: new Date().toISOString() }).eq("id", up.id);
      return json(r.ok ? { ok: true, to: ud.user.email } : { error: "Test email failed: " + r.error }, r.ok ? 200 : 502);
    }

    if (body.action === "send") {
      if (!up.test_sent_at) return json({ error: "Send yourself a test first, and check it." }, 400);
      const { data: engs, error: ee } = await admin.from("engineers").select("id,full_name,email,email_token,product_emails,status").eq("status", "approved");
      if (ee) return json({ error: ee.message }, 500);
      const { data: done } = await admin.from("product_update_sends").select("engineer_id").eq("update_id", up.id).eq("ok", true);
      const already = new Set((done || []).map((d: any) => d.engineer_id));
      let sent = 0, failed = 0, skipped = 0, optedOut = 0;
      for (const e of (engs || [])) {
        if (!e.product_emails) { optedOut++; continue; }
        if (!e.email || already.has(e.id)) { skipped++; continue; }
        const unsubUrl = base + e.email_token;
        const r = await sendOne(e.email, up.subject, emailHtml(String(e.full_name || "").split(" ")[0], up.body, unsubUrl), up.reply_to, unsubUrl);
        await admin.from("product_update_sends").upsert({ update_id: up.id, engineer_id: e.id, email: e.email, ok: r.ok, error: r.error, sent_at: new Date().toISOString() });
        if (r.ok) sent++; else failed++;
        await new Promise((res) => setTimeout(res, 600)); // stay under the email provider's rate limit
      }
      const total = (up.sent_count || 0) + sent;
      await admin.from("product_updates").update({ sent_at: up.sent_at || new Date().toISOString(), sent_count: total, updated_at: new Date().toISOString() }).eq("id", up.id);
      return json({ ok: true, sent, failed, skipped_already_or_no_email: skipped, opted_out: optedOut });
    }
    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    console.error("send-update error:", e);
    return json({ error: "Something went wrong." }, 500);
  }
});
