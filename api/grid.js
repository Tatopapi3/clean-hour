// Vercel serverless function: holds the Electricity Maps key (env var) and
// returns the data the Clean Hour app needs. Deploy on Vercel, then set
// ELECTRICITYMAPS_TOKEN in the project's Environment Variables.
//
// GET /api/grid?zone=US-CAL-CISO   or   /api/grid?lat=..&lon=..
//
// Fallback: if no token is set (or live fetch fails), serves data/{region}_insight.json
// (EIA-derived historical averages) so the app always returns real data.

import { readFileSync } from "fs";
import { join } from "path";

// ── Input handling (inlined so this function is a single self-contained file;
//    Vercel's bundling of sibling modules from api/ proved unreliable) ──
// Input handling for /api/grid, kept apart from the handler so it can be tested
// without Vercel or the network.
//
// Why this exists: the handler used to pass `zone` straight to the upstream API
// and use the raw query string as a cache key. Anyone could fill the cache with
// junk keys (memory growth) or spend the Electricity Maps quota on made-up zones.

// Zones that have an EIA fallback file under data/, i.e. the ones the app serves.
const ZONE_TO_EIA = {
  "US-CAL-CISO": "cal",
  "US-TEX-ERCO": "tex",
  "US-NY-NYIS": "nyis",
};

const DEFAULT_ZONE = "US-CAL-CISO";

// Contiguous US plus a margin.
const LAT_RANGE = [24, 50];
const LON_RANGE = [-125, -66];

/** Returns a supported zone, null when none was given, or throws RangeError. */
function parseZone(value) {
  if (value === undefined || value === "") return null;
  if (typeof value !== "string" || !Object.hasOwn(ZONE_TO_EIA, value)) {
    throw new RangeError(`Unsupported zone. Use one of: ${Object.keys(ZONE_TO_EIA).join(", ")}`);
  }
  return value;
}

/** Returns {lat, lon} rounded to 0.1 degree (about 10 km: plenty for a grid
 *  operator, and it keeps the cache key space small), null when neither was
 *  given, or throws RangeError. */
function parseCoords(lat, lon) {
  if ((lat === undefined || lat === "") && (lon === undefined || lon === "")) return null;
  const la = typeof lat === "string" && lat.trim() !== "" ? Number(lat) : NaN;
  const lo = typeof lon === "string" && lon.trim() !== "" ? Number(lon) : NaN;
  if (!Number.isFinite(la) || !Number.isFinite(lo)) throw new RangeError("lat and lon must both be numbers");
  if (la < LAT_RANGE[0] || la > LAT_RANGE[1] || lo < LON_RANGE[0] || lo > LON_RANGE[1]) {
    throw new RangeError("lat/lon outside the supported area (contiguous US)");
  }
  return { lat: Math.round(la * 10) / 10, lon: Math.round(lo * 10) / 10 };
}

/** Small TTL cache with a hard size cap (oldest entry evicted first). */
class TtlCache {
  constructor(ttlMs, maxEntries = 100, now = () => Date.now()) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.map = new Map();
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.map.delete(key);
      return null;
    }
    return entry.data;
  }
  set(key, data) {
    this.map.delete(key); // re-insert so it counts as newest
    this.map.set(key, { data, expiresAt: this.now() + this.ttlMs });
    while (this.map.size > this.maxEntries) this.map.delete(this.map.keys().next().value);
  }
  get size() {
    return this.map.size;
  }
}

// Named exports exist only so tests can reach the helpers.
export { DEFAULT_ZONE, TtlCache, ZONE_TO_EIA, parseCoords, parseZone };

const EM = "https://api.electricitymap.org/v3/carbon-intensity";
const TTL_MS = 10 * 60 * 1000; // 10 minutes, matches CDN s-maxage
const cache = new TtlCache(TTL_MS, 100);

function hourLabel(h) {
  const ap = h < 12 ? "am" : "pm";
  const h12 = h % 12 || 12;
  return `${h12}${ap}`;
}

async function em(path, params, token) {
  const url = new URL(`${EM}/${path}`);
  for (const k in params) url.searchParams.set(k, params[k]);
  const r = await fetch(url, { headers: { "auth-token": token } });
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return r.json();
}

// Rough geographic bounding boxes → EIA region (for lat/lon fallback when no zone given)
function latLonToRegion(lat, lon) {
  lat = parseFloat(lat); lon = parseFloat(lon);
  if (lon < -114)                                  return "cal";   // California
  if (lat < 37 && lon > -107 && lon < -93)         return "tex";   // Texas
  if (lat > 40 && lon > -80  && lon < -69)         return "nyis";  // New York
  // PJM Mid-Atlantic dropped — coordinates in that bounding box fall back to "cal"
  return "cal";
}

function eiaFallback(zone, lat, lon) {
  const region = (zone && ZONE_TO_EIA[zone]) ||
                 (lat && lon ? latLonToRegion(lat, lon) : null) ||
                 "cal";
  let filePath = join(process.cwd(), "data", `${region}_insight.json`);
  try { readFileSync(filePath); } catch { filePath = join(process.cwd(), "data", "cal_insight.json"); }
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  const hourly = new Array(24).fill(null);
  for (const { hour, carbon_intensity } of raw.hourly_avg) {
    hourly[hour] = Math.round(carbon_intensity);
  }
  const swing = Math.round(raw.daily_swing_pct);
  const gridfit = swing >= 30 ? "high" : swing >= 15 ? "moderate" : "low";
  const cleanest = {
    start: hourLabel(raw.cleanest_hour),
    end: hourLabel((raw.cleanest_hour + 2) % 24),
    value: Math.round(raw.min_intensity),
    savings_pct: Math.round(raw.pct_saved),
  };
  const marginalHourly = new Array(24).fill(null);
  for (const { hour, marginal_intensity } of raw.marginal_avg || []) {
    marginalHourly[hour] = marginal_intensity != null ? Math.round(marginal_intensity) : null;
  }
  return {
    zone: zone || "US-CAL-CISO",
    current: raw.current_intensity,
    hourly,
    swing,
    gridfit,
    cleanest,
    current_marginal: raw.current_marginal_intensity != null ? Math.round(raw.current_marginal_intensity) : null,
    marginal_hourly: marginalHourly,
    next_clean_window: raw.next_clean_window || null,
    marginal_note: raw.marginal_note,
    combined_verdict: raw.combined_verdict || null,
    source: "eia-fallback",
  };
}

export default async function handler(req, res) {
  const token = process.env.ELECTRICITYMAPS_TOKEN;
  let zone, lat, lon;
  try {
    zone = parseZone(req.query.zone);
    const coords = parseCoords(req.query.lat, req.query.lon);
    if (coords) ({ lat, lon } = coords);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  if (!token) {
    try {
      res.setHeader("Cache-Control", "s-maxage=3600, stale-while-revalidate");
      return res.status(200).json(eiaFallback(zone, lat, lon));
    } catch (e) {
      return res.status(500).json({ error: "No token and EIA insight file unavailable" });
    }
  }

  const cacheKey = lat && lon ? `${lat},${lon}` : (zone || DEFAULT_ZONE);
  const cached = cache.get(cacheKey);
  if (cached) {
    res.setHeader("Cache-Control", "s-maxage=600, stale-while-revalidate");
    return res.status(200).json(cached);
  }

  const geo = lat && lon ? { lat, lon } : null;

  try {
    // latest -> current value + resolve zone if using coordinates
    const latest = await em("latest", geo || { zone }, token);
    const resolvedZone = latest.zone || zone || "US-CAL-CISO";
    const current = latest.carbonIntensity ?? null;

    // history -> 24h clock + daily swing
    const hist = await em("history", { zone: resolvedZone }, token);
    const hourly = new Array(24).fill(null);
    for (const p of hist.history || []) {
      if (p.carbonIntensity == null) continue;
      const h = new Date(p.datetime).getHours();
      hourly[h] = Math.round(p.carbonIntensity);
    }
    const vals = hourly.filter((v) => v != null);
    const swing = vals.length ? Math.round(((Math.max(...vals) - Math.min(...vals)) / Math.max(...vals)) * 100) : 0;
    const gridfit = swing >= 30 ? "high" : swing >= 15 ? "moderate" : "low";

    // forecast -> cleanest upcoming window (next 24h)
    let cleanest = null;
    try {
      const fc = await em("forecast", { zone: resolvedZone }, token);
      const now = Date.now();
      const up = (fc.forecast || [])
        .map((p) => ({ t: new Date(p.datetime), v: p.carbonIntensity }))
        .filter((p) => p.v != null && p.t.getTime() >= now && p.t.getTime() < now + 24 * 3600e3);
      if (up.length) {
        const best = up.reduce((a, b) => (b.v < a.v ? b : a));
        const worst = Math.max(...up.map((p) => p.v));
        const base = current || worst;
        cleanest = {
          start: hourLabel(best.t.getHours()),
          end: hourLabel((best.t.getHours() + 2) % 24),
          value: Math.round(best.v),
          savings_pct: base ? Math.max(0, Math.round(((base - best.v) / base) * 100)) : 0,
        };
      }
    } catch (e) { /* forecast optional */ }

    const result = { zone: resolvedZone, current, hourly, swing, gridfit, cleanest };
    cache.set(cacheKey, result);
    res.setHeader("Cache-Control", "s-maxage=600, stale-while-revalidate");
    res.status(200).json(result);
  } catch (e) {
    try {
      res.setHeader("Cache-Control", "s-maxage=3600, stale-while-revalidate");
      return res.status(200).json({ ...eiaFallback(zone, lat, lon), live_error: String(e.message || e) });
    } catch {
      res.status(502).json({ error: String(e.message || e) });
    }
  }
}
