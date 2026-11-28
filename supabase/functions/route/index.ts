// ============================================================
// route — maps for the engineer's day (OpenRouteService, key kept on the server).
//   geocode  { address, postcode, job_id? | base? }  → coordinates (postcodes.io first, then ORS); saves them on the job / base
//   legs     { points: [{lat,lng}] }                  → road miles + minutes for each leg in that order, and the line to draw
//   optimise { start, end?, stops: [{id,lat,lng,from?,to?,service_min?}], day_start?, day_end? } → best order keeping
//            arrival windows ("HH:MM"), arrival times, stops that can't be fitted, then legs for that order
// Only coordinates/postcodes are sent to the map services — never names.
// Pin quality: "ok" street match agreeing with the postcode · "approx" postcode only · "check" street guess without a postcode
// Secret: ORS_API_KEY
// ============================================================
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ORS = Deno.env.get("ORS_API_KEY") || "";
const ORS_URL = "https://api.heigit.org"; // OpenRouteService moved here (api.openrouteservice.org was shut down Nov 2026)
const DAILY = 300;
const MI = 1609.344;
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const r1 = (n: number) => Math.round(n * 10) / 10;
export const PC_RE = /\b([A-Z]{1,2}[0-9][A-Z0-9]?)\s*([0-9][A-Z]{2})\b/i;
export function findPostcode(postcode: string, address: string): string {
  const m = PC_RE.exec(String(postcode || "")) || PC_RE.exec(String(address || ""));
  return m ? (m[1] + " " + m[2]).toUpperCase() : "";
}
const okLatLng = (lat: number, lng: number) => isFinite(lat) && isFinite(lng) && lat > 49 && lat < 61.5 && lng > -9 && lng < 2.5; // Great Britain / NI
function distKm(a: number[], b: number[]) { // [lat,lng]
  const R = 6371, dLat = (b[0] - a[0]) * Math.PI / 180, dLng = (b[1] - a[1]) * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * Math.PI / 180) * Math.cos(b[0] * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
export function hhmmToSec(t: string, dflt: number): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ""));
  return m ? Math.min(86399, Number(m[1]) * 3600 + Number(m[2]) * 60) : dflt;
}
export function secToHHMM(s: number): string { s = Math.max(0, Math.round(s / 60)); return String(Math.floor(s / 60) % 24).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0"); }

async function orsFetch(path: string, body: unknown | null, method = "POST") {
  const r = await fetch(ORS_URL + path, { method, headers: { Authorization: ORS, "Content-Type": "application/json", Accept: "application/json, application/geo+json" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let d: any = null; try { d = JSON.parse(t); } catch (_e) { d = null; }
  if (!r.ok) throw new Error("ors_" + r.status + ":" + (d && d.error ? JSON.stringify(d.error).slice(0, 200) : t.slice(0, 200)));
  return d;
}

export async function geocode(address: string, postcode: string) {
  const pc = findPostcode(postcode, address);
  let pcPoint: number[] | null = null;
  if (pc) {
    const r = await fetch("https://api.postcodes.io/postcodes/" + encodeURIComponent(pc));
    if (r.ok) { const d = await r.json(); if (d && d.result && okLatLng(d.result.latitude, d.result.longitude)) pcPoint = [d.result.latitude, d.result.longitude]; }
  }
  // Exact street address from ORS when there's more than a postcode; must agree with the postcode if we have one
  const addr = String(address || "").trim();
  if (ORS && addr && addr.replace(PC_RE, "").replace(/[\s,]+/g, "").length > 3) {
    try {
      const q = new URLSearchParams({ text: addr + (pc && addr.toUpperCase().indexOf(pc.replace(" ", "")) === -1 && addr.toUpperCase().indexOf(pc) === -1 ? ", " + pc : ""), "boundary.country": "GB", size: "1" });
      const d = await orsFetch("/pelias/v1/search?" + q.toString(), null, "GET");
      const f = d && d.features && d.features[0];
      if (f) {
        const lng = f.geometry.coordinates[0], lat = f.geometry.coordinates[1], conf = Number(f.properties && f.properties.confidence) || 0;
        const near = pcPoint ? distKm(pcPoint, [lat, lng]) <= 2 : true;
        // With a postcode the street match is checked against it ("ok"); without one it's a best guess the engineer should check
        if (okLatLng(lat, lng) && near && conf >= (pcPoint ? 0.6 : 0.8)) return { lat, lng, status: pcPoint ? "ok" : "check", label: String(f.properties.label || "").slice(0, 160), source: "ors" };
      }
    } catch (e) { console.error("geocode ors:", String(e)); }
  }
  if (pcPoint) return { lat: pcPoint[0], lng: pcPoint[1], status: "approx", label: pc, source: "postcode" };
  return { status: "failed", error: pc ? "Couldn't find that postcode." : "Couldn't place that address — add the postcode." };
}

export async function legs(points: { lat: number; lng: number }[]) {
  const coords = points.map((p) => [Number(p.lng), Number(p.lat)]);
  const d = await orsFetch("/openrouteservice/v2/directions/driving-car/geojson", { coordinates: coords, units: "m", instructions: true, geometry_simplify: true });
  const f = d.features[0], segs = (f.properties && f.properties.segments) || [];
  const out = segs.map((s: any) => ({ miles: r1(s.distance / MI), minutes: Math.round(s.duration / 60) }));
  const tot = f.properties.summary || { distance: 0, duration: 0 };
  return { legs: out, total_miles: r1(tot.distance / MI), total_minutes: Math.round(tot.duration / 60), line: f.geometry.coordinates.map((c: number[]) => [Math.round(c[1] * 1e5) / 1e5, Math.round(c[0] * 1e5) / 1e5]) };
}

export async function optimise(b: any) {
  const stops = (Array.isArray(b.stops) ? b.stops : []).filter((s: any) => okLatLng(Number(s.lat), Number(s.lng))).slice(0, 48);
  if (!stops.length) throw new Error("no_stops");
  const start = b.start, end = b.end || b.start;
  const dayStart = hhmmToSec(b.day_start, 7 * 3600), dayEnd = Math.max(hhmmToSec(b.day_end, 20 * 3600), dayStart + 3600);
  const vehicle: any = { id: 1, profile: "driving-car", time_window: [dayStart, dayEnd] };
  if (start && okLatLng(Number(start.lat), Number(start.lng))) vehicle.start = [Number(start.lng), Number(start.lat)];
  if (end && okLatLng(Number(end.lat), Number(end.lng))) vehicle.end = [Number(end.lng), Number(end.lat)];
  const jobs = stops.map((s: any, i: number) => {
    const j: any = { id: i + 1, location: [Number(s.lng), Number(s.lat)], service: Math.max(0, Math.min(8 * 60, Number(s.service_min) || 60)) * 60 };
    if (s.from || s.to) { const a = hhmmToSec(s.from, dayStart), z = hhmmToSec(s.to, dayEnd); if (z > a) j.time_windows = [[a, z]]; }
    return j;
  });
  const d = await orsFetch("/vroom/v0", { jobs, vehicles: [vehicle] });
  const route = d.routes && d.routes[0];
  const order: any[] = [];
  if (route) for (const st of route.steps) if (st.type === "job") { const s = stops[st.job - 1]; order.push({ id: s.id, arrive: secToHHMM(st.arrival), wait_minutes: Math.round((st.waiting_time || 0) / 60) }); }
  const unassigned = (d.unassigned || []).map((u: any) => stops[u.id - 1] && stops[u.id - 1].id).filter(Boolean);
  const pts: any[] = [];
  if (vehicle.start) pts.push({ lat: vehicle.start[1], lng: vehicle.start[0] });
  for (const o of order) { const s = stops.find((x: any) => x.id === o.id); pts.push({ lat: s.lat, lng: s.lng }); }
  if (vehicle.end) pts.push({ lat: vehicle.end[1], lng: vehicle.end[0] });
  const lg = pts.length >= 2 ? await legs(pts) : { legs: [], total_miles: 0, total_minutes: 0, line: [] };
  // Realistic times: leave at the start of the day, drive, wait for the window to open if early, work, move on
  let t = dayStart, li = vehicle.start ? 0 : -1;
  for (let i = 0; i < order.length; i++) {
    const s = stops.find((x: any) => x.id === order[i].id);
    const drive = li >= 0 && lg.legs[li] ? lg.legs[li].minutes * 60 : 0; li++;
    const open = s.from ? hhmmToSec(s.from, 0) : 0, close = s.to ? hhmmToSec(s.to, 86399) : 86399;
    if (i === 0) t = Math.max(t, open - drive); // leave just in time for the first window
    const arrive = t + drive, startWork = Math.max(arrive, open);
    order[i].arrive = secToHHMM(startWork); order[i].wait_minutes = Math.round((startWork - arrive) / 60);
    order[i].late = arrive > close; order[i].drive_minutes = Math.round(drive / 60); order[i].miles = li - 1 >= 0 && lg.legs[li - 1] ? lg.legs[li - 1].miles : 0;
    if (i === 0 && !vehicle.start) order[i].miles = 0;
    t = startWork + Math.max(0, Math.min(8 * 60, Number(s.service_min) || 60)) * 60;
  }
  const back = vehicle.end && lg.legs.length ? lg.legs[lg.legs.length - 1] : null;
  return { order, unassigned, leave_at: order.length ? secToHHMM(hhmmToSec(order[0].arrive, dayStart) - order[0].wait_minutes * 60 - order[0].drive_minutes * 60) : null, home_by: back ? secToHHMM(t + back.minutes * 60) : secToHHMM(t), ...lg };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  try {
    if (!ORS) return json({ error: "Maps aren't set up yet (ORS_API_KEY missing)." }, 500);
    const admin = createClient(SUPABASE_URL, SERVICE, { auth: { persistSession: false } });
    let uid: string | null = null, sb: any = null;
    {
      const token = (req.headers.get("Authorization") || "").replace("Bearer ", "").trim();
      sb = createClient(SUPABASE_URL, ANON, { global: { headers: { Authorization: "Bearer " + token } }, auth: { persistSession: false, autoRefreshToken: false } });
      const { data: ud } = await sb.auth.getUser();
      if (!ud?.user) return json({ error: "Your session has expired — please refresh and sign in again." }, 401);
      const { data: eng } = await sb.from("engineers").select("id").eq("id", ud.user.id).maybeSingle();
      if (!eng) return json({ error: "Route planning is for HomeLinq Pro engineers." }, 403);
      uid = ud.user.id;
      const { data: n } = await admin.rpc("bump_route_usage", { p_engineer: uid });
      if (Number(n) > DAILY) return json({ error: "You've reached today's limit for map requests — it resets at midnight." }, 429);
    }
    const b = await req.json().catch(() => ({}));
    if (b.action === "geocode") {
      const g: any = await geocode(String(b.address || "").slice(0, 300), String(b.postcode || "").slice(0, 12));
      if (g.status === "failed") return json(g);
      if (sb && b.job_id && /^[0-9a-f-]{36}$/i.test(String(b.job_id))) await sb.from("jobs").update({ lat: g.lat, lng: g.lng, geo_status: g.status, geo_label: g.label || null }).eq("id", b.job_id);
      if (sb && b.customer_id && /^[0-9a-f-]{36}$/i.test(String(b.customer_id))) await sb.from("engineer_customers").update({ lat: g.lat, lng: g.lng }).eq("id", b.customer_id);
      if (sb && b.base) await sb.from("engineers").update({ base_address: String(b.address || "").slice(0, 300) || null, base_postcode: findPostcode(b.postcode, b.address) || null, base_lat: g.lat, base_lng: g.lng }).eq("id", uid);
      return json(g);
    }
    if (b.action === "legs") {
      const pts = (Array.isArray(b.points) ? b.points : []).filter((p: any) => okLatLng(Number(p.lat), Number(p.lng))).slice(0, 50);
      if (pts.length < 2) return json({ error: "Need at least two places." }, 400);
      return json(await legs(pts));
    }
    if (b.action === "optimise") return json(await optimise(b));
    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    const m = String(e);
    console.error("route error:", m);
    if (m.indexOf("no_stops") !== -1) return json({ error: "None of the jobs have a map location yet." }, 400);
    if (/ors_4(01|03)/.test(m)) return json({ error: "The map service rejected our key — check ORS_API_KEY." }, 502);
    if (/ors_429/.test(m)) return json({ error: "The map service is busy — try again in a minute." }, 503);
    return json({ error: "Couldn't work out the route just now — please try again." }, 502);
  }
});
