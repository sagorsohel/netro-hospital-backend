/**
 * Maps helpers for delivery: road distance + address search.
 *
 * Free by default (OpenStreetMap: OSRM for road distance, Nominatim for addresses).
 * Put GOOGLE_MAPS_API_KEY in .env and the same functions use Google instead
 * (Routes API for distance, Geocoding API for addresses) — no app update needed.
 * If the road service is down or slow, distance falls back to the straight line × the road factor.
 */
const GOOGLE_KEY = () => (process.env.GOOGLE_MAPS_API_KEY || "").trim();
const OSRM_URL = () => (process.env.OSRM_URL || "https://router.project-osrm.org").replace(/\/$/, "");
const NOMINATIM_URL = () => (process.env.NOMINATIM_URL || "https://nominatim.openstreetmap.org").replace(/\/$/, "");
// Nominatim asks every app to name itself
const USER_AGENT = "NetroPharmacyDelivery/1.0";
const TIMEOUT_MS = 4000;

export const isLat = (v) => Number.isFinite(Number(v)) && Math.abs(Number(v)) <= 90 && v !== null && v !== "";
export const isLng = (v) => Number.isFinite(Number(v)) && Math.abs(Number(v)) <= 180 && v !== null && v !== "";
export const validPoint = (p) => Boolean(p) && isLat(p.lat) && isLng(p.lng) && !(Number(p.lat) === 0 && Number(p.lng) === 0);

/** straight-line distance in km */
export const haversineKm = (a, b) => {
  const R = 6371;
  const rad = (d) => (Number(d) * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

const getJson = async (url, init = {}) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

const googleRouteKm = async (from, to) => {
  const json = await getJson("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Goog-Api-Key": GOOGLE_KEY(), "X-Goog-FieldMask": "routes.distanceMeters" },
    body: JSON.stringify({
      origin: { location: { latLng: { latitude: Number(from.lat), longitude: Number(from.lng) } } },
      destination: { location: { latLng: { latitude: Number(to.lat), longitude: Number(to.lng) } } },
      travelMode: "DRIVE",
    }),
  });
  const m = json?.routes?.[0]?.distanceMeters;
  if (!Number.isFinite(m)) throw new Error("no route");
  return m / 1000;
};

const osrmRouteKm = async (from, to) => {
  const url = `${OSRM_URL()}/route/v1/driving/${Number(from.lng)},${Number(from.lat)};${Number(to.lng)},${Number(to.lat)}?overview=false`;
  const json = await getJson(url, { headers: { "User-Agent": USER_AGENT } });
  const m = json?.routes?.[0]?.distance;
  if (json?.code !== "Ok" || !Number.isFinite(m)) throw new Error("no route");
  return m / 1000;
};

// same two points asked again within a few minutes (quote, then order) → same answer, no second call
const cache = new Map();
const CACHE_MS = 15 * 60 * 1000;
const cacheKey = (a, b) => [a.lat, a.lng, b.lat, b.lng].map((n) => Number(n).toFixed(5)).join(",");

/**
 * Road distance from the pharmacy to the customer.
 * @returns {{ km: number, source: "google" | "osrm" | "straight_line" }}
 */
export const getDistanceKm = async (from, to, roadFactor = 1.3) => {
  const key = cacheKey(from, to);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  let value = null;
  if (GOOGLE_KEY()) {
    try {
      value = { km: await googleRouteKm(from, to), source: "google" };
    } catch (e) {
      console.warn("⚠️ Google route failed, trying OSRM:", e?.message || e);
    }
  }
  if (!value) {
    try {
      value = { km: await osrmRouteKm(from, to), source: "osrm" };
    } catch (e) {
      console.warn("⚠️ OSRM route failed, using straight line:", e?.message || e);
    }
  }
  if (!value) value = { km: haversineKm(from, to) * (Number(roadFactor) || 1.3), source: "straight_line" };
  value.km = Math.round(value.km * 100) / 100;

  cache.set(key, { at: Date.now(), value });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return value;
};

const shortAddress = (a) => (a || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 5).join(", ");

/** address text for a point on the map */
export const reverseGeocode = async (lat, lng) => {
  if (GOOGLE_KEY()) {
    try {
      const j = await getJson(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${Number(lat)},${Number(lng)}&language=en&key=${GOOGLE_KEY()}`);
      if (j?.results?.[0]) return { address: j.results[0].formatted_address, source: "google" };
    } catch (e) {
      console.warn("⚠️ Google geocode failed:", e?.message || e);
    }
  }
  try {
    const j = await getJson(`${NOMINATIM_URL()}/reverse?format=json&zoom=18&lat=${Number(lat)}&lon=${Number(lng)}`, {
      headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" },
    });
    return { address: shortAddress(j?.display_name), source: "osm" };
  } catch {
    return { address: "", source: "none" };
  }
};

/** search places by text (Bangladesh only) */
export const searchPlaces = async (q) => {
  const text = String(q || "").trim().slice(0, 120);
  if (text.length < 3) return [];
  if (GOOGLE_KEY()) {
    try {
      const j = await getJson(
        `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(text)}&components=country:BD&key=${GOOGLE_KEY()}`
      );
      if (Array.isArray(j?.results) && j.results.length) {
        return j.results.slice(0, 6).map((r) => ({ name: r.formatted_address, lat: r.geometry.location.lat, lng: r.geometry.location.lng }));
      }
    } catch (e) {
      console.warn("⚠️ Google search failed:", e?.message || e);
    }
  }
  try {
    const j = await getJson(`${NOMINATIM_URL()}/search?format=json&countrycodes=bd&limit=6&q=${encodeURIComponent(text)}`, {
      headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" },
    });
    return (Array.isArray(j) ? j : []).map((r) => ({ name: shortAddress(r.display_name), lat: Number(r.lat), lng: Number(r.lon) }));
  } catch {
    return [];
  }
};
