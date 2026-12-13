// Input handling for /api/grid, kept apart from the handler so it can be tested
// without Vercel or the network.
//
// Why this exists: the handler used to pass `zone` straight to the upstream API
// and use the raw query string as a cache key. Anyone could fill the cache with
// junk keys (memory growth) or spend the Electricity Maps quota on made-up zones.

// Zones that have an EIA fallback file under data/, i.e. the ones the app serves.
export const ZONE_TO_EIA = {
  "US-CAL-CISO": "cal",
  "US-TEX-ERCO": "tex",
  "US-NY-NYIS": "nyis",
};

export const DEFAULT_ZONE = "US-CAL-CISO";

// Contiguous US plus a margin.
const LAT_RANGE = [24, 50];
const LON_RANGE = [-125, -66];

/** Returns a supported zone, null when none was given, or throws RangeError. */
export function parseZone(value) {
  if (value === undefined || value === "") return null;
  if (typeof value !== "string" || !Object.hasOwn(ZONE_TO_EIA, value)) {
    throw new RangeError(`Unsupported zone. Use one of: ${Object.keys(ZONE_TO_EIA).join(", ")}`);
  }
  return value;
}

/** Returns {lat, lon} rounded to 0.1 degree (about 10 km: plenty for a grid
 *  operator, and it keeps the cache key space small), null when neither was
 *  given, or throws RangeError. */
export function parseCoords(lat, lon) {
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
export class TtlCache {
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
