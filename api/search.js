// Vercel Serverless Function: project semantic-search proxy for OpenRouter.
//
// Why a proxy? The OpenRouter API key MUST stay server-side. Putting it in
// app.js would expose it to anyone who views source. This function is the
// only thing that ever sees process.env.OPENROUTER_API_KEY.
//
// Setup:
//   1. Get an OpenRouter API key (https://openrouter.ai/keys).
//   2. In Vercel -> Project -> Settings -> Environment Variables, add:
//        OPENROUTER_API_KEY = sk-or-v1-...
//      Optional:
//        OPENROUTER_MODEL   = anthropic/claude-haiku-4.5  (default below)
//        OPENROUTER_REFERER = https://your-domain.example
//        OPENROUTER_TITLE   = Bangalore Site
//   3. Redeploy.
//
// Protocol:
//   POST /api/search
//   body: { query: "near metro, under 1.5cr, 3BHK" }
//   200: { matches: ["Project Name", ...], reason?: "...short rationale..." }
//   4xx/5xx: { error: "..." }
//
// Notes on key safety:
// - Key is read from process.env only; never echoed in responses.
// - We rate-limit by IP (best-effort, in-memory) and cap query length.
// - We send the FULL project list from server-side disk (data/projects.json),
//   not from the client, so a malicious caller can't make us spend tokens on
//   their own arbitrary payloads.

import fs from "node:fs/promises";
import path from "node:path";
import "dotenv/config";

const DEFAULT_MODEL = "google/gemini-3.1-flash-lite";
const MAX_QUERY_LEN = 240;
const MAX_MATCHES = 40;
const RL_WINDOW_MS = 60_000; // 60s
const RL_MAX = 20; // 20 requests / IP / minute
const LLM_TIMEOUT_MS = 20_000; // per upstream call (gpt-5-mini reasoning can be slow)
const AGENT_WALL_MS = 50_000;  // total wall-clock budget for one request
const AGENT_MAX_ITER = 6;      // max LLM round-trips per request (geocode + distance + optional web_search + finalise)
const AGENT_MAX_TOOLS = 20;    // hard cap on tool calls per request
const OSRM_BASE = "https://router.project-osrm.org";

// --- geocoding + web-search knobs ---
// Bangalore bounding box (west, north, east, south) used to keep geocoder
// results inside the city instead of matching same-named places elsewhere.
const BLR_VIEWBOX = { west: 77.30, north: 13.30, east: 77.90, south: 12.65 };
const BLR_CENTER = { lat: 12.9716, lng: 77.5946 };
const NOMINATIM_BASE = "https://nominatim.openstreetmap.org/search";
const PHOTON_BASE = "https://photon.komoot.io/api/";
const GEO_TIMEOUT_MS = 5000;
// Nominatim's usage policy asks for <=1 req/s and a real User-Agent.
const NOMINATIM_MIN_GAP_MS = 1100;
const GEO_UA = "bangalore-site/1.0 (property map search; +https://github.com/midhunharikumar)";

const PARALLEL_BASE = "https://api.parallel.ai/v1/search";
const WEB_TIMEOUT_MS = 12_000;

// Per-tool budgets. The global AGENT_MAX_TOOLS still applies on top of these;
// these stop one expensive tool from eating the whole allowance.
const MAX_GEOCODE_CALLS = 8;
const MAX_WEB_SEARCH_CALLS = 3;

// --- known Bangalore landmarks (lowercase keys; values are [lat, lng]) ---
// The agent reaches these via the geocode tool, which checks this table first. Add freely.
const LANDMARKS = {
  airport: [13.1986, 77.7066],
  "kempegowda airport": [13.1986, 77.7066],
  "bangalore airport": [13.1986, 77.7066],
  kia: [13.1986, 77.7066],
  bial: [13.1986, 77.7066],

  "manyata tech park": [13.0480, 77.6217],
  manyata: [13.0480, 77.6217],
  itpl: [12.9858, 77.7370],
  "whitefield itpl": [12.9858, 77.7370],
  "embassy tech village": [12.9302, 77.6916],
  "rmz ecoworld": [12.9251, 77.6855],
  "salarpuria knowledge city": [12.9230, 77.6840],
  "ecospace": [12.9263, 77.6886],
  "global village tech park": [12.9242, 77.5118],

  "mg road": [12.9756, 77.6063],
  "m.g. road": [12.9756, 77.6063],
  cbd: [12.9756, 77.6063],
  brigade: [12.9728, 77.6069],
  "brigade road": [12.9728, 77.6069],
  "majestic": [12.9774, 77.5712],
  "kempegowda bus station": [12.9774, 77.5712],
  "city railway station": [12.9777, 77.5685],

  "electronic city": [12.8451, 77.6602],
  "e-city": [12.8451, 77.6602],
  ecity: [12.8451, 77.6602],

  "outer ring road": [12.9351, 77.6826],
  orr: [12.9351, 77.6826],
  "sarjapur road": [12.9069, 77.6985],
  "sarjapur main road": [12.9069, 77.6985],
  "bannerghatta road": [12.8900, 77.5970],
  "kanakapura road": [12.8800, 77.5400],
  "hosur road": [12.8800, 77.6500],
  "old madras road": [13.0220, 77.7080],
  "old airport road": [12.9450, 77.6720],
  "mysore road": [12.9425, 77.5093],
  "tumkur road": [13.0608, 77.4825],

  // localities (centroids)
  whitefield: [12.9698, 77.7500],
  sarjapur: [12.8589, 77.7858],
  devanahalli: [13.2484, 77.7117],
  yelahanka: [13.1007, 77.5963],
  hebbal: [13.0357, 77.5970],
  "hsr layout": [12.9082, 77.6476],
  "jp nagar": [12.9082, 77.5855],
  banashankari: [12.9250, 77.5470],
  koramangala: [12.9352, 77.6245],
  indiranagar: [12.9719, 77.6412],
  jayanagar: [12.9290, 77.5830],
  malleshwaram: [13.0035, 77.5709],
  rajajinagar: [12.9899, 77.5512],
  marathahalli: [12.9560, 77.7010],
  bellandur: [12.9258, 77.6764],
  hennur: [13.0560, 77.6444],
  bommanahalli: [12.8920, 77.6190],

  "cubbon park": [12.9762, 77.5928],
  lalbagh: [12.9507, 77.5848],
  "forum mall": [12.9343, 77.6101],
};

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Curated-table lookup. The fuzzy pass matches on WORD BOUNDARIES only: a raw
// substring test let 3-letter keys hit inside unrelated words ("Bialkonda" ->
// bial -> airport, "KIADB Aerospace Park" -> kia -> airport), which silently
// returned wrong coordinates AND stopped resolvePlace from ever reaching the
// geocoders. Short keys (orr, kia, cbd) still resolve via the exact match above.
const FUZZY_MIN_LEN = 4;

function findLandmark(raw) {
  const k = String(raw || "").toLowerCase().trim();
  if (!k) return null;
  if (LANDMARKS[k]) return { name: k, lat: LANDMARKS[k][0], lng: LANDMARKS[k][1] };

  // Prefer the longest (most specific) key that appears as a whole word/phrase.
  let best = null;
  for (const [key, [lat, lng]] of Object.entries(LANDMARKS)) {
    if (key.length < FUZZY_MIN_LEN) continue;
    const re = new RegExp(`\\b${escapeRe(key)}\\b`);
    const hit = re.test(k) || (k.length >= FUZZY_MIN_LEN && new RegExp(`\\b${escapeRe(k)}\\b`).test(key));
    if (hit && (!best || key.length > best.name.length)) best = { name: key, lat, lng };
  }
  return best;
}

// --- geocoding -------------------------------------------------------------
// The curated LANDMARKS table above covers ~60 well-known places. Anything else
// -- "Hoodi Circle", "Kadugodi Tree Park", "5th Block Jayanagar", a street
// address -- used to return not_found, leaving the agent with no coordinates to
// reason about. resolvePlace() adds two free OSM geocoders behind the table:
//   1. LANDMARKS  (instant, curated, always wins)
//   2. Nominatim  (bounded to the Bangalore viewbox)
//   3. Photon     (fuzzier; catches partial/colloquial names Nominatim misses,
//                  e.g. "Sathanur Bagalur Main Road")
// Results are cached in-process so repeated queries cost nothing.

const geoCache = new Map(); // lowercased query -> resolved object (or null)
const GEO_CACHE_MAX = 500;

function inBlr(lat, lng) {
  return (
    lat >= BLR_VIEWBOX.south &&
    lat <= BLR_VIEWBOX.north &&
    lng >= BLR_VIEWBOX.west &&
    lng <= BLR_VIEWBOX.east
  );
}

async function fetchJson(url, timeoutMs, headers) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: headers || {} });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// Serialize Nominatim calls so we never exceed ~1 req/s, per their usage policy.
let nominatimGate = Promise.resolve();
function nominatimSlot() {
  const mine = nominatimGate.then(
    () => new Promise((r) => setTimeout(r, NOMINATIM_MIN_GAP_MS)),
  );
  nominatimGate = mine;
  return mine;
}

async function nominatimGeocode(q) {
  await nominatimSlot();
  const u = new URL(NOMINATIM_BASE);
  u.searchParams.set("q", `${q}, Bengaluru, Karnataka, India`);
  u.searchParams.set("format", "json");
  u.searchParams.set("limit", "1");
  u.searchParams.set("addressdetails", "0");
  u.searchParams.set(
    "viewbox",
    `${BLR_VIEWBOX.west},${BLR_VIEWBOX.north},${BLR_VIEWBOX.east},${BLR_VIEWBOX.south}`,
  );
  u.searchParams.set("bounded", "1");
  const j = await fetchJson(u.toString(), GEO_TIMEOUT_MS, {
    "User-Agent": GEO_UA,
    "Accept-Language": "en",
  });
  const hit = Array.isArray(j) ? j[0] : null;
  if (!hit) return null;
  const lat = parseFloat(hit.lat);
  const lng = parseFloat(hit.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !inBlr(lat, lng)) return null;
  return {
    name: q,
    lat: +lat.toFixed(5),
    lng: +lng.toFixed(5),
    display: String(hit.display_name || "").slice(0, 140),
    source: "nominatim",
  };
}

async function photonGeocode(q) {
  const u = new URL(PHOTON_BASE);
  u.searchParams.set("q", `${q} Bengaluru`);
  u.searchParams.set("limit", "5");
  u.searchParams.set("lat", String(BLR_CENTER.lat));
  u.searchParams.set("lon", String(BLR_CENTER.lng));
  const j = await fetchJson(u.toString(), GEO_TIMEOUT_MS, { "User-Agent": GEO_UA });
  for (const f of j?.features || []) {
    const c = f?.geometry?.coordinates;
    if (!Array.isArray(c) || c.length < 2) continue;
    const lng = +c[0];
    const lat = +c[1];
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !inBlr(lat, lng)) continue;
    const pr = f.properties || {};
    const display = [pr.name, pr.street, pr.district, pr.city, pr.state]
      .filter(Boolean)
      .join(", ")
      .slice(0, 140);
    return {
      name: q,
      lat: +lat.toFixed(5),
      lng: +lng.toFixed(5),
      display,
      source: "photon",
    };
  }
  return null;
}

async function resolvePlace(raw) {
  const q = String(raw || "").trim();
  if (q.length < 2) return null;
  const key = q.toLowerCase();
  if (geoCache.has(key)) return geoCache.get(key);

  let out = null;
  const lm = findLandmark(q);
  if (lm) {
    out = { ...lm, display: lm.name, source: "landmark" };
  } else {
    out = (await nominatimGeocode(q)) || (await photonGeocode(q));
  }

  if (geoCache.size >= GEO_CACHE_MAX) geoCache.clear();
  geoCache.set(key, out);
  return out;
}

// --- web search (Parallel Search API) ---------------------------------------
// Gives the agent fresh, off-catalog context: possession dates, RERA numbers,
// recent launch news, what a locality is known for. Degrades to a soft error
// (never a thrown exception) so a missing key or an unpaid account just means
// the agent answers from the catalog alone.
async function parallelSearch(query, objective) {
  const key = process.env.PARALLEL_API_KEY;
  if (!key) return { error: "web_search_not_configured" };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), WEB_TIMEOUT_MS);
  try {
    const r = await fetch(PARALLEL_BASE, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "x-api-key": key },
      body: JSON.stringify({
        search_queries: [String(query).slice(0, 200)],
        objective: String(
          objective || `Bangalore real-estate context for: ${query}`,
        ).slice(0, 300),
        mode: "turbo",
        max_chars_total: 4000,
        advanced_settings: {
          max_results: 4,
          location: "IN",
          excerpt_settings: { max_chars_per_result: 600 },
        },
      }),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      console.log(`[web_search] upstream_${r.status}: ${body.slice(0, 200)}`);
      // 402 = out of credit, 401 = bad key. Both are operator problems, not
      // query problems -- tell the agent to carry on without web results.
      if (r.status === 402) return { error: "web_search_no_credit" };
      if (r.status === 401 || r.status === 403) return { error: "web_search_unauthorized" };
      return { error: "web_search_upstream_" + r.status };
    }
    const j = await r.json();
    const results = (j?.results || []).slice(0, 4).map((x) => ({
      title: String(x.title || "").slice(0, 120),
      url: String(x.url || "").slice(0, 200),
      date: x.publish_date || null,
      excerpt: (Array.isArray(x.excerpts) ? x.excerpts.join(" ") : "").slice(0, 600),
    }));
    return { results };
  } catch (e) {
    return { error: e?.name === "AbortError" ? "web_search_timeout" : "web_search_error" };
  } finally {
    clearTimeout(t);
  }
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

let metroStationsCache = null;
async function loadMetroStations() {
  if (metroStationsCache) return metroStationsCache;
  const p = path.join(process.cwd(), "data", "metro.json");
  const raw = await fs.readFile(p, "utf8");
  const parsed = JSON.parse(raw);
  const out = [];
  for (const line of parsed.lines || []) {
    for (const s of line.stations || []) {
      out.push({ n: s.n, lat: s.lat, lng: s.lng, line: line.name, st: s.st });
    }
  }
  metroStationsCache = out;
  return out;
}

let auctionsCache = null;
let auctionsMetaCache = null;
async function loadAuctions() {
  if (auctionsCache) return auctionsCache;
  try {
    const p = path.join(process.cwd(), "data", "auctions.json");
    const raw = await fs.readFile(p, "utf8");
    const parsed = JSON.parse(raw);
    auctionsMetaCache = parsed.meta || null;
    auctionsCache = (parsed.sites || [])
      .filter((a) => Number.isFinite(a.lat) && Number.isFinite(a.lng))
      .map((a) => ({
        site_no: String(a.site_no || ""),
        layout: a.layout || "",
        village: a.village || "",
        lat: a.lat,
        lng: a.lng,
        area_sqm: a.area_sqm || null,
      }));
  } catch {
    auctionsCache = []; // no auctions.json yet -- tool will just return empty
  }
  return auctionsCache;
}

let schoolsCache = null;
async function loadSchools() {
  if (schoolsCache) return schoolsCache;
  const p = path.join(process.cwd(), "data", "schools.json");
  const raw = await fs.readFile(p, "utf8");
  const parsed = JSON.parse(raw);
  schoolsCache = (parsed.schools || [])
    .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng))
    .map((x) => ({
      n: x.n,
      loc: x.loc || "",
      lat: x.lat,
      lng: x.lng,
      b: x.b || "",
      z: x.z || "",
    }));
  return schoolsCache;
}

function tokenContains(hay, needle) {
  return String(hay || "").toLowerCase().includes(String(needle || "").toLowerCase());
}

// Shared implementation for "nearest items of some kind".
// items: [{..., lat, lng}]; returns up to k closest to (lat,lng) within max_km,
// each augmented with km; stable sort by distance ascending.
function pickNearest(items, lat, lng, k, max_km, filterFn) {
  const out = [];
  for (const it of items) {
    if (filterFn && !filterFn(it)) continue;
    const km = haversineKm(lat, lng, it.lat, it.lng);
    if (max_km != null && km > max_km) continue;
    out.push({ ...it, km: +km.toFixed(2) });
  }
  out.sort((a, b) => a.km - b.km);
  return out.slice(0, k);
}

// OSRM public demo: 'driving' or 'foot' (walking) profiles. Returns { minutes, km } or { error }.
async function osrmRoute(fromLat, fromLng, toLat, toLng, profile) {
  const prof = profile === "walking" ? "foot" : "driving";
  // OSRM: /route/v1/{profile}/{lng,lat;lng,lat}
  const url = `${OSRM_BASE}/route/v1/${prof}/${fromLng},${fromLat};${toLng},${toLat}?overview=false&alternatives=false`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) return { error: "osrm_" + r.status };
    const j = await r.json();
    const route = j?.routes?.[0];
    if (!route) return { error: "no_route" };
    return {
      minutes: Math.round(route.duration / 60),
      km: +(route.distance / 1000).toFixed(1),
      profile: prof,
    };
  } catch (e) {
    return { error: e?.name === "AbortError" ? "osrm_timeout" : "osrm_error" };
  } finally {
    clearTimeout(t);
  }
}

// --- tool schema sent to the LLM ---
const TOOLS = [
  {
    type: "function",
    function: {
      name: "geocode",
      description:
        "Resolve ANY Bangalore place to lat/lng: a landmark (airport, ITPL, Manyata, MG Road), a locality (Whitefield, Hennur), a street or road (Bagalur Main Road, Sarjapur-Attibele Road), a junction or micro-landmark (Hoodi Circle, Kadugodi Tree Park, Jayanagar 5th Block), or a full street address. Checks a curated landmark table first, then OpenStreetMap geocoders. Returns { name, lat, lng, display, source } or { error: 'not_found' }. Use this for EVERY place name in the query -- never guess coordinates.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "Place, address, road or landmark in Bangalore. Do not append 'Bangalore' -- that is added automatically. Examples: 'Hoodi Circle', 'manyata tech park', '5th Block Jayanagar', 'Sathanur Bagalur Main Road', 'Kadugodi Tree Park'.",
          },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "Search the live web for Bangalore real-estate context the catalog does not carry: possession/completion dates, RERA numbers, recent launch or price news, builder reputation, what a locality or address is near, whether a project exists at all. Returns { results: [{ title, url, date, excerpt }] } or { error }. Slow (~1-3s) and budget-limited to 3 calls -- use it only when the catalog genuinely cannot answer, and never for plain distance questions (use geocode + haversine_km instead). If it returns an error, carry on using the catalog alone.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Concise keyword search query, 3-8 words. Example: 'Sobha Neopolis Panathur possession date'.",
          },
          objective: {
            type: "string",
            description:
              "One sentence on what you are trying to learn, to focus the search.",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "haversine_km",
      description:
        "Straight-line distance in km between two coordinates. Fast, no network. Good first-pass filter before calling route_minutes.",
      parameters: {
        type: "object",
        properties: {
          lat1: { type: "number" },
          lng1: { type: "number" },
          lat2: { type: "number" },
          lng2: { type: "number" },
        },
        required: ["lat1", "lng1", "lat2", "lng2"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "route_minutes",
      description:
        "Real-road driving or walking time in minutes between two coordinates via OSRM. Slow (~300ms-1s) — only use when straight-line distance is ambiguous or the user explicitly asked about driving/walking time.",
      parameters: {
        type: "object",
        properties: {
          from_lat: { type: "number" },
          from_lng: { type: "number" },
          to_lat: { type: "number" },
          to_lng: { type: "number" },
          profile: { type: "string", enum: ["driving", "walking"] },
        },
        required: ["from_lat", "from_lng", "to_lat", "to_lng", "profile"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "nearest_metro",
      description:
        "Find the nearest metro station to a coordinate. Returns { name, line, status, km } where status is 'op' (operational), 'uc' (under construction) or 'pp' (planned).",
      parameters: {
        type: "object",
        properties: {
          lat: { type: "number" },
          lng: { type: "number" },
        },
        required: ["lat", "lng"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "nearest_bda_sites",
      description:
        "Find BDA e-auction residential sites (plots) nearest to a coordinate, filtered as requested. Returns an array of up to k sites: { site_no, layout, village, lat, lng, area_sqm, km }. BDA sites are individual plots currently up for auction on eauctions.bdakarnataka.in -- NOT apartment projects. Use this when the user asks about auction plots, BDA sites, residential land, or 'sites near X'. Do NOT use this for apartment or villa searches.",
      parameters: {
        type: "object",
        properties: {
          lat: { type: "number" },
          lng: { type: "number" },
          k: { type: "integer", description: "Max sites to return. Default 12, cap 40." },
          max_km: { type: "number", description: "Optional straight-line radius in km. Omit for no cap." },
          min_area_sqm: { type: "number", description: "Optional minimum plot area in square meters (~45 sqm = 30x40 ft, ~110 sqm = 30x40 ft corner, ~230 sqm = 50x80 ft)." },
          max_area_sqm: { type: "number", description: "Optional maximum plot area in square meters." },
          layout_contains: { type: "string", description: "Optional substring match against layout name (case-insensitive). Examples: 'Arkavathy', 'Anjanapura', 'Banashankari', 'JP Nagar', 'BTM', 'Kumaraswamy'." },
        },
        required: ["lat", "lng"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "nearest_schools",
      description:
        "Find reputed schools nearest to a coordinate. Returns an array of up to k schools: { n, loc, lat, lng, b (board: CBSE/ICSE/IB/IGCSE/State/Multiple), z (zone), km }. Use this for 'schools near X', 'good schools around Y', or to check whether a project / BDA site has schools nearby.",
      parameters: {
        type: "object",
        properties: {
          lat: { type: "number" },
          lng: { type: "number" },
          k: { type: "integer", description: "Max schools to return. Default 6, cap 20." },
          max_km: { type: "number", description: "Optional straight-line radius in km. Omit for no cap." },
          board: { type: "string", description: "Optional board filter: CBSE, ICSE, IB, IGCSE, State, or Multiple." },
        },
        required: ["lat", "lng"],
      },
    },
  },
];

async function executeTool(name, args) {
  try {
    if (name === "geocode" || name === "landmark_coords") {
      const f = await resolvePlace(args?.name);
      return f || { error: "not_found" };
    }
    if (name === "web_search") {
      const q = String(args?.query || "").trim();
      if (q.length < 2) return { error: "bad_args" };
      return await parallelSearch(q, args?.objective);
    }
    if (name === "haversine_km") {
      const { lat1, lng1, lat2, lng2 } = args || {};
      if ([lat1, lng1, lat2, lng2].some((v) => typeof v !== "number"))
        return { error: "bad_args" };
      return { km: +haversineKm(lat1, lng1, lat2, lng2).toFixed(2) };
    }
    if (name === "route_minutes") {
      const { from_lat, from_lng, to_lat, to_lng, profile } = args || {};
      if ([from_lat, from_lng, to_lat, to_lng].some((v) => typeof v !== "number"))
        return { error: "bad_args" };
      return await osrmRoute(from_lat, from_lng, to_lat, to_lng, profile || "driving");
    }
    if (name === "nearest_metro") {
      const { lat, lng } = args || {};
      if (typeof lat !== "number" || typeof lng !== "number")
        return { error: "bad_args" };
      const stations = await loadMetroStations();
      let best = null;
      for (const s of stations) {
        const km = haversineKm(lat, lng, s.lat, s.lng);
        if (!best || km < best.km)
          best = { name: s.n, line: s.line, status: s.st, km: +km.toFixed(2) };
      }
      return best || { error: "no_metro" };
    }
    if (name === "nearest_bda_sites") {
      const { lat, lng, k, max_km, min_area_sqm, max_area_sqm, layout_contains } = args || {};
      if (typeof lat !== "number" || typeof lng !== "number")
        return { error: "bad_args" };
      const sites = await loadAuctions();
      if (sites.length === 0) return { sites: [], note: "no_auctions_loaded" };
      const kk = Math.max(1, Math.min(40, k || 12));
      const items = pickNearest(sites, lat, lng, kk, max_km ?? null, (a) => {
        if (min_area_sqm != null && (a.area_sqm == null || a.area_sqm < min_area_sqm)) return false;
        if (max_area_sqm != null && (a.area_sqm == null || a.area_sqm > max_area_sqm)) return false;
        if (layout_contains && !tokenContains(a.layout + " " + a.village, layout_contains)) return false;
        return true;
      });
      return { sites: items, meta: { total: sites.length, batch_id: auctionsMetaCache?.batch_id } };
    }
    if (name === "nearest_schools") {
      const { lat, lng, k, max_km, board } = args || {};
      if (typeof lat !== "number" || typeof lng !== "number")
        return { error: "bad_args" };
      const sch = await loadSchools();
      const kk = Math.max(1, Math.min(20, k || 6));
      const items = pickNearest(sch, lat, lng, kk, max_km ?? null, (x) => {
        if (board && !tokenContains(x.b, board)) return false;
        return true;
      });
      return { schools: items };
    }
    return { error: "unknown_tool" };
  } catch (e) {
    return { error: "tool_error: " + String(e?.message || e).slice(0, 120) };
  }
}

// in-memory rate-limit bucket (resets per cold start; good enough for abuse damping)
const rl = new Map(); // ip -> [timestamps]

let projectsCache = null;
let projectsCacheAt = 0;
const PROJECTS_TTL = 5 * 60 * 1000; // 5 min

console.log("OPENROUTER_API_KEY set?", !!process.env.OPENROUTER_API_KEY);

async function loadProjects() {
  if (projectsCache && Date.now() - projectsCacheAt < PROJECTS_TTL)
    return projectsCache;
  const p = path.join(process.cwd(), "data", "projects.json");
  const raw = await fs.readFile(p, "utf8");
  const parsed = JSON.parse(raw);
  projectsCache = parsed.projects.map((pr, i) => ({
    i,
    name: pr.name,
    builder: pr.builder,
    loc: pr.loc,
    lat: pr.lat,
    lng: pr.lng,
    type: pr.type,
    status: pr.status,
    price: pr.price,
    note: pr.note,
  }));
  projectsCacheAt = Date.now();
  return projectsCache;
}

function clientIp(req) {
  return (
    req.headers["x-forwarded-for"] ||
    req.socket?.remoteAddress ||
    "unknown"
  )
    .toString()
    .split(",")[0]
    .trim();
}

function rateLimited(ip) {
  const now = Date.now();
  const arr = (rl.get(ip) || []).filter((t) => now - t < RL_WINDOW_MS);
  arr.push(now);
  rl.set(ip, arr);
  return arr.length > RL_MAX;
}

function buildPrompt(projects, query) {
  // Catalog row format: index|name|builder|locality|lat|lng|type|status|price|note(<=160 chars).
  // The model gets coords inline so it can pass them to distance tools without lookups.
  const lines = projects
    .map((p) =>
      [
        p.i,
        p.name,
        p.builder,
        p.loc,
        p.lat,
        p.lng,
        p.type,
        p.status,
        p.price,
        (p.note || "").slice(0, 160),
      ]
        .map((x) => String(x ?? "").replace(/\|/g, "/"))
        .join("|"),
    )
    .join("\n");

  const sys =
    "You are a search filter for a Bangalore property map. The user can ask about three KINDS of things, and you decide which ones the query is about:" +
    "\n  (a) Apartment/villa PROJECTS — listed one per line in the catalog below (format: index|name|builder|locality|lat|lng|type|status|price|note). These are new builds from tier-1 developers." +
    "\n  (b) BDA e-AUCTION SITES — individual residential PLOTS currently up for auction by the Bangalore Development Authority. You read these via the nearest_bda_sites tool (they are NOT in the catalog). About 100 sites per cycle, each is a plot (roughly 45-230 sqm), not an apartment." +
    "\n  (c) SCHOOLS — curated list of reputed schools (CBSE/ICSE/IB/IGCSE/State/Multiple boards). You read these via the nearest_schools tool." +
    "\n\nRouting the query to the right kind(s):" +
    "\n- 'apartment', 'builder name', 'villa', 'flat', '3BHK', '4BHK', 'launch', 'under construction', 'ready', 'sobha', 'prestige', 'brigade', 'godrej' etc. → PROJECTS only." +
    "\n- 'BDA', 'auction', 'auction site', 'plot', 'residential site', 'site <number>', 'BDA plot', '30x40', '30x50 ft' → BDA sites. Many users say 'site' meaning a BDA plot." +
    "\n- 'school', 'schools near X', 'good schools', board names (CBSE, ICSE, IB) → SCHOOLS." +
    "\n- Combined queries are fine: 'BDA site near a good school' → call both tools; '3BHK near CBSE schools in Whitefield' → projects + schools." +
    "\n- If the user did not mention BDA/auction/plot/site and did not mention schools, DO NOT return auction or school results, even if a location was mentioned. Only call those tools when the query is clearly about them." +
    "\n\nYou have tools available:" +
    "\n- geocode(name): resolve ANY Bangalore place to lat/lng — landmark, locality, road, junction, micro-landmark or full street address. Required for every place name in the query." +
    "\n- haversine_km(lat1,lng1,lat2,lng2): cheap straight-line distance" +
    "\n- route_minutes(from,to,profile): real driving or walking minutes via OSRM (slower; only when needed)" +
    "\n- nearest_metro(lat,lng): nearest metro station + km" +
    "\n- nearest_bda_sites(lat,lng,k?,max_km?,min_area_sqm?,max_area_sqm?,layout_contains?): up to k BDA auction plots nearest to a point, sorted by distance. For 'BDA sites near X', use this with the geocoded X. For 'plots in Arkavathy', pass the layout_contains filter." +
    "\n- nearest_schools(lat,lng,k?,max_km?,board?): up to k schools nearest to a point, sorted by distance. For 'schools near a BDA site' or 'schools near a project', pass that site's or project's lat/lng. For 'CBSE schools near X', set board='CBSE'." +
    "\n- web_search(query, objective): live web results for facts the catalog does not carry (slow, max 3 calls)" +
    "\n\nHANDLING ADDRESSES AND PLACE NAMES (important):" +
    "\n- The query may name a place that does NOT appear anywhere in the catalog — a junction ('Hoodi Circle'), a road ('Bagalur Main Road'), a block ('Jayanagar 5th Block'), a micro-landmark ('Kadugodi Tree Park'), or a full street address. This is normal and is NOT a reason to return an empty result." +
    "\n- For any such place: call geocode(name) to get its lat/lng, then rank catalog projects by haversine_km from that point (or call nearest_bda_sites / nearest_schools for those kinds) and return the nearest sensible ones. Default to a ~5 km radius when the user gives no distance, and widen to ~10 km rather than returning nothing." +
    "\n- NEVER invent coordinates for a place, and never reject a query just because the place string does not literally match a locality field." +
    "\n- If geocode returns not_found, try one shorter or more canonical form (drop house/plot numbers, keep the road or locality — 'No 104, Srinivasa Nagar, Sathanur' becomes 'Sathanur'). If that still fails, try web_search to learn which locality the address sits in, then geocode that locality." +
    "\n\nWhen to use tools (BE FRUGAL — strict budget of 20 tool calls TOTAL across the whole conversation):" +
    "\n- For text-only PROJECT queries ('luxury whitefield', 'sobha plots', 'ready-to-move near metro'), DO NOT call tools. Use the lat/lng + locality fields in the catalog to reason directly." +
    "\n- Only call route_minutes when the user explicitly asks 'X minutes drive/walk'. Even then: call haversine_km on no more than 15 candidates first to short-list to ~6, then route_minutes on those 6 only." +
    "\n- Use geocode at most once per distinct place mentioned (max 8 calls). It is cheap and cached — prefer it over guessing." +
    "\n- Use nearest_metro at most 6 times per query. For 'near metro station', you can usually short-list using haversine_km from a small set of major stations rather than nearest_metro on every project." +
    "\n- Use nearest_bda_sites once per anchor point (default k=12, widen max_km to 10 km if the first call returns fewer than ~5). Return the site_no values for matches." +
    "\n- Use nearest_schools once per anchor point (default k=6). Return the n (school name) values for matches." +
    "\n- Use web_search (max 3 calls) ONLY for facts absent from the catalog: possession/completion timelines, RERA status, recent price or launch news, builder reputation, or what an unfamiliar address is near. Do not use it for distances. If it errors, continue with the catalog and still return your best matches." +
    "\n\nSynonym hints (helpful when no tool needed): " +
    "'near airport' = Devanahalli/Yelahanka/Bagalur/Hennur/Jakkur/Shettigere; " +
    "'IT corridor' = Whitefield/Sarjapur/ORR/Bellandur/Marathahalli/E-City; " +
    "'affordable' = under ~1.2 Cr or 1/2 BHK; " +
    "'luxury' = 3+ Cr or premium/ultra-luxury wording; " +
    "'ready to move' / 'under construction' = match the status field. " +
    "\n\nWhen done, respond with STRICT JSON ONLY (no prose, no code fences):" +
    "\n  {\"matches\":[<integer project indexes>],\"auctions\":[\"<site_no>\",...],\"schools\":[\"<school name>\",...],\"reason\":\"<one sentence on what you matched and why>\"}" +
    "\nInclude only the arrays relevant to the query (empty arrays are fine for kinds the query did not ask about). Cap each array at 40.";

  const user = `Query: ${query}\n\nCatalog (${projects.length} rows):\n${lines}`;

  return { sys, user };
}

// Single OpenRouter chat-completion call. Pass `tools: TOOLS` to allow tool calls;
// pass `forceJson: true` on the final turn to demand JSON-only output.
async function openRouterTurn({ messages, model, referer, title, withTools, forceJson }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);
  const body = {
    model,
    messages,
    temperature: 0,
    max_tokens: forceJson ? 2000 : 4000,
    // Pin OpenRouter to the exact model we asked for. Without this it can
    // silently fall back to whatever provider it likes (Mercury, etc.),
    // which breaks tool calling + strict-JSON contracts.
    provider: {
      allow_fallbacks: false,
    },
  };
  if (withTools) {
    body.tools = TOOLS;
    body.tool_choice = "auto";
    // Note: parallel_tool_calls is OpenAI-specific. Leaving it off keeps the
    // request portable across providers (Anthropic, Google, etc.).
  }
  if (forceJson) body.response_format = { type: "json_object" };
  console.log(
    `[openrouter] sending model=${model} withTools=${!!withTools} forceJson=${!!forceJson} msgs=${messages.length}`
  );
  try {
    const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        ...(referer ? { "HTTP-Referer": referer } : {}),
        ...(title ? { "X-Title": title } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      // Pull the error body for visibility (not echoed to client).
      const errText = await r.text().catch(() => "");
      console.log(`[openrouter] upstream_${r.status}: ${errText.slice(0, 300)}`);
      throw new Error(`upstream_${r.status}`);
    }
    const j = await r.json();
    console.log(
      `[openrouter] returned model=${j?.model} finish=${j?.choices?.[0]?.finish_reason} tool_calls=${j?.choices?.[0]?.message?.tool_calls?.length || 0}`
    );
    return j;
  } finally {
    clearTimeout(timer);
  }
}

// Run the agent: call the LLM with tools, execute any tool_calls, loop until
// it returns a final assistant message with no tool_calls (or we hit a cap).
// Returns { content, trace } where content is the final JSON string and trace
// is a short list of tool invocations for debugging.
async function runAgent({ sys, user, model, referer, title, onEvent }) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const startedAt = Date.now();
  const trace = [];
  const messages = [
    { role: "system", content: sys },
    { role: "user", content: user },
  ];
  let totalToolCalls = 0;
  const perTool = new Map(); // tool name -> calls used
  const PER_TOOL_CAP = { geocode: MAX_GEOCODE_CALLS, web_search: MAX_WEB_SEARCH_CALLS };

  for (let iter = 0; iter < AGENT_MAX_ITER; iter++) {
    const elapsed = Date.now() - startedAt;
    if (elapsed > AGENT_WALL_MS) {
      trace.push({ note: "wall_clock_exceeded", elapsed });
      break;
    }
    // On the last iteration, force JSON-only output (no more tool round-trips).
    const isFinal = iter === AGENT_MAX_ITER - 1 || totalToolCalls >= AGENT_MAX_TOOLS;
    emit({ t: "think", iter });
    const j = await openRouterTurn({
      messages,
      model,
      referer,
      title,
      withTools: !isFinal,
      forceJson: isFinal,
    });
    const choice = j?.choices?.[0];
    const msg = choice?.message;
    if (!msg) {
      trace.push({ iter, note: "no_message", finish: choice?.finish_reason });
      break;
    }
    // Push the assistant message verbatim (must include tool_calls for the next turn to be valid).
    messages.push(msg);

    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (toolCalls.length === 0) {
      // Final assistant message
      trace.push({ iter, finish: choice.finish_reason, tools: 0 });
      return { content: msg.content || "", trace };
    }

    // Execute tool calls in parallel
    const results = await Promise.all(
      toolCalls.map(async (tc) => {
        totalToolCalls++;
        if (totalToolCalls > AGENT_MAX_TOOLS) {
          return { tc, out: { error: "tool_call_cap" } };
        }
        const tname = tc.function?.name;
        const used = (perTool.get(tname) || 0) + 1;
        perTool.set(tname, used);
        if (PER_TOOL_CAP[tname] && used > PER_TOOL_CAP[tname]) {
          // Budget spent on this specific tool. Tell the model plainly so it
          // finalises from what it already has instead of retrying.
          return {
            tc,
            out: {
              error: `${tname}_budget_exhausted`,
              hint: "Answer from the catalog and results you already have.",
            },
          };
        }
        let args = {};
        try { args = JSON.parse(tc.function?.arguments || "{}"); } catch {}
        const t0 = Date.now();
        emit({ t: "tool", name: tname, args });
        const out = await executeTool(tc.function?.name, args);
        emit({ t: "tool_end", name: tname, ms: Date.now() - t0 });
        trace.push({
          iter,
          tool: tc.function?.name,
          args,
          out,
          ms: Date.now() - t0,
        });
        return { tc, out };
      })
    );
    for (const { tc, out } of results) {
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(out).slice(0, 4000),
      });
    }
  }
  // We reached the cap without a clean final answer. Try one last forced-JSON turn.
  emit({ t: "think", iter: AGENT_MAX_ITER, final: true });
  try {
    const j = await openRouterTurn({
      messages: [
        ...messages,
        { role: "user", content: "Tool/iteration cap reached. Respond now with the final JSON only." },
      ],
      model,
      referer,
      title,
      withTools: false,
      forceJson: true,
    });
    const c = j?.choices?.[0]?.message?.content || "";
    trace.push({ note: "forced_final" });
    return { content: c, trace };
  } catch (e) {
    trace.push({ note: "forced_final_failed", error: String(e?.message || e) });
    return { content: "", trace };
  }
}

function parseAgentContent(text, validCount) {
  let parsed = null;
  // 1. strict parse
  if (text) {
    try { parsed = JSON.parse(text); } catch {}
  }
  // 2. extract first {...} block (handles "Here it is: { ... }" or trailing junk)
  if (!parsed && text) {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) { try { parsed = JSON.parse(m[0]); } catch {} }
  }
  // 3. last resort: pull integers from text
  if (!parsed && text) {
    const ints = [...text.matchAll(/\b(\d{1,3})\b/g)].map((m) => +m[1]);
    parsed = { matches: ints, reason: "" };
  }
  if (!parsed) parsed = { matches: [], reason: "" };
  const matches = Array.isArray(parsed.matches) ? parsed.matches : [];
  const cleaned = [];
  const seen = new Set();
  for (const v of matches) {
    const n = typeof v === "number" ? v : parseInt(v, 10);
    if (Number.isInteger(n) && n >= 0 && n < validCount && !seen.has(n)) {
      seen.add(n);
      cleaned.push(n);
      if (cleaned.length >= MAX_MATCHES) break;
    }
  }
  // String-valued arrays for the other kinds. Trim, dedupe, cap. The handler
  // will cross-check them against the real catalogs before responding.
  function cleanStrings(arr) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    const sseen = new Set();
    for (const v of arr) {
      const t = String(v == null ? "" : v).trim();
      if (!t) continue;
      if (sseen.has(t)) continue;
      sseen.add(t);
      out.push(t);
      if (out.length >= MAX_MATCHES) break;
    }
    return out;
  }
  return {
    matches: cleaned,
    auctions: cleanStrings(parsed.auctions),
    schools: cleanStrings(parsed.schools),
    reason: String(parsed.reason || "").slice(0, 200),
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "method_not_allowed" });
    return;
  }
  if (!process.env.OPENROUTER_API_KEY) {
    res.status(503).json({ error: "not_configured" });
    return;
  }

  const ip = clientIp(req);
  if (rateLimited(ip)) {
    res.status(429).json({ error: "rate_limited" });
    return;
  }

  try {
    const body =
      typeof req.body === "string"
        ? JSON.parse(req.body || "{}")
        : req.body || {};
    const query = String(body.query || "")
      .trim()
      .slice(0, MAX_QUERY_LEN);
    if (query.length < 2) {
      res.status(400).json({ error: "query_too_short" });
      return;
    }

    const projects = await loadProjects();
    const { sys, user } = buildPrompt(projects, query);

    // Resolve model. Guard against bad providers that don't honor the tools +
    // strict-JSON contract (we've been losing to Mercury via env overrides).
    const envModel = process.env.OPENROUTER_MODEL;
    const BLOCKED = /(^|\/)(inception|mercury)\b/i;
    let model = envModel || DEFAULT_MODEL;
    let modelSource = envModel ? "env" : "default";
    if (BLOCKED.test(model)) {
      console.log(
        `[search] WARNING: env OPENROUTER_MODEL='${envModel}' is blocked (no tool support). Forcing ${DEFAULT_MODEL}.`
      );
      model = DEFAULT_MODEL;
      modelSource = "forced_default";
    }
    console.log(
      `[search] env.OPENROUTER_MODEL=${envModel} resolved=${model} source=${modelSource}`
    );

    const referer = process.env.OPENROUTER_REFERER || "";
    const title = process.env.OPENROUTER_TITLE || "Bangalore Site";

    // Streaming mode: the client asks for NDJSON and gets one JSON object per
    // line as the agent works — {t:"think"} / {t:"tool"} / {t:"tool_end"} —
    // finishing with {t:"result", matches, reason}. Everything above this point
    // (auth, rate limit, validation) still answers with a normal JSON status
    // code, because nothing has been written to the socket yet.
    const wantsStream = String(req.headers?.accept || "").includes(
      "application/x-ndjson"
    );
    let streaming = false;
    const send = (obj) => {
      if (!streaming) return;
      try { res.write(JSON.stringify(obj) + "\n"); } catch {}
    };
    if (wantsStream) {
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      // Defeat proxy buffering so events arrive as they happen, not in one lump.
      res.setHeader("X-Accel-Buffering", "no");
      res.statusCode = 200;
      // Push headers now; without this some runtimes hold the response open
      // and the whole stream lands in one lump at the end.
      if (typeof res.flushHeaders === "function") res.flushHeaders();
      streaming = true;
      send({ t: "start", projects: projects.length });
    }

    const { content, trace } = await runAgent({
      sys, user, model, referer, title,
      onEvent: wantsStream ? send : undefined,
    });
    const parsed = parseAgentContent(content, projects.length);
    const { matches, reason } = parsed;

    // Translate indexes -> names so the client doesn't depend on array order
    const names = matches.map((i) => projects[i]?.name).filter(Boolean);

    // Validate auction site_nos + school names against the real catalogs.
    // Use what we can resolve server-side; silently drop anything unknown.
    const [auctionCat, schoolCat] = await Promise.all([loadAuctions(), loadSchools()]);
    const auctionById = new Map(auctionCat.map((a) => [a.site_no, a]));
    const schoolByName = new Map(schoolCat.map((x) => [x.n, x]));
    const auctionIds = parsed.auctions
      .map((s) => String(s).trim())
      .filter((s) => auctionById.has(s))
      .slice(0, MAX_MATCHES);
    const schoolNames = parsed.schools
      .map((s) => String(s).trim())
      .filter((s) => schoolByName.has(s))
      .slice(0, MAX_MATCHES);

    // One-line summary log for the dev terminal
    const toolSummary = trace
      .filter((t) => t.tool)
      .map((t) => `${t.tool}(${t.ms || 0}ms)`)
      .join(", ");
    console.log(
      `[search] q=${JSON.stringify(query)} model=${model} projects=${names.length} auctions=${auctionIds.length} schools=${schoolNames.length} tools=[${toolSummary}]`
    );

    const payload = {
      matches: names,
      auctions: auctionIds,
      schools: schoolNames,
      reason,
    };
    if (streaming) {
      send({ t: "result", ...payload });
      res.end();
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(payload);
  } catch (e) {
    const msg = (e && e.message) || "error";
    // Once bytes are on the wire we can't change the status code — report the
    // failure as a final event instead so the client can fall back cleanly.
    if (res.headersSent) {
      try { res.write(JSON.stringify({ t: "error", error: String(msg).slice(0, 120) }) + "\n"); } catch {}
      try { res.end(); } catch {}
      return;
    }
    // Map known failure modes to safe codes
    if (msg === "upstream_429")
      return res.status(429).json({ error: "upstream_rate_limited" });
    if (msg.startsWith("upstream_"))
      return res.status(502).json({ error: msg });
    if (e?.name === "AbortError")
      return res.status(504).json({ error: "timeout" });
    res.status(500).json({ error: "internal_error" });
  }
}
