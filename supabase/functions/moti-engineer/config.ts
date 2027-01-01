// Environment settings for Moti (project secrets). Imported by index.ts.
export const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
export const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
export const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const VAPID_PUBLIC = Deno.env.get("VAPID_PUBLIC_KEY") || "";
const VAPID_PRIVATE = Deno.env.get("VAPID_PRIVATE_KEY") || "";
const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") || "mailto:hello@homelinq.co.uk";
export function aiHeaders(): Record<string, string> {
  return { "x-api-key": Deno.env.get("ANTHROPIC_API_KEY")!, "anthropic-version": "2023-06-01", "content-type": "application/json" };
}
export async function sendPush(sb: any, title: string, bodyText: string): Promise<void> {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) return;
  try {
    const { data } = await sb.from("push_subscriptions").select("id,subscription");
    if (!data || !data.length) return;
    const mod: any = await import("npm:web-push@3.6.7");
    const webpush: any = mod.default || mod;
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
    const payload = JSON.stringify({ title, body: bodyText, url: "moti.html" });
    for (const row of data) {
      try {
        await webpush.sendNotification(row.subscription, payload);
      } catch (err: any) {
        const code = err && err.statusCode;
        if (code === 404 || code === 410) {
          await sb.from("push_subscriptions").delete().eq("id", row.id);
        }
      }
    }
  } catch (_e) {
    console.error("push send skipped:", _e);
  }
}

