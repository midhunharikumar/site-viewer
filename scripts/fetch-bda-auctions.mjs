#!/usr/bin/env node
// Fetch the current BDA (Bangalore Development Authority) e-auction map
// feed and emit a normalized JSON layer for the app.
//
//   https://eauctions.bdakarnataka.in/map
//
// The map on that page is driven by a single static file:
//
//   GET https://eauctions.bdakarnataka.in/kml.kmz   (a zipped KML)
//
// Each Placemark describes one BDA residential site up for auction, with:
//   LAYER, Sl. No., Village Na, Site No., East-West, North-Sout, Area in Sq, Location
//   Polygon coordinates (lon,lat,alt tuples) for the plot boundary.
//
// This script:
//   1. Downloads the KMZ (TLS: see TLS NOTE below)
//   2. Inflates its single kmz.kml entry with Node's zlib (no deps)
//   3. Parses placemarks (targeted regex -- the file shape is stable, see
//      kml_schema in meta)
//   4. Writes data/auctions.json with normalized records
//   5. Snapshots to data/auctions/history/<batch_id>.json on batch rollover,
//      so we can diff across BDA auction cycles
//
// TLS NOTE: the BDA server ships only the leaf cert and skips the Sectigo
// intermediate. We supplement the trust store with scripts/lib/bda-ca.pem and
// bind that bundle to the fetch for this host, so Node can verify the chain
// without touching the system CA store. If BDA ever fixes its chain this is a
// no-op; if they rotate CA, replace the PEM file.
//
//   npm run auctions                    # fetch and write data/auctions.json
//   npm run auctions -- --dry-run       # fetch and report, do not write
//   npm run auctions -- --verbose       # print per-site extraction lines

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import https from 'node:https';
import tls from 'node:tls';
import { URL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_URL = 'https://eauctions.bdakarnataka.in/kml.kmz';
const PORTAL_URL = 'https://eauctions.bdakarnataka.in/map';
const OUT = join(ROOT, 'data', 'auctions.json');
const HISTORY_DIR = join(ROOT, 'data', 'auctions', 'history');
const CA_BUNDLE = join(ROOT, 'scripts', 'lib', 'bda-ca.pem');

function parseArgs(argv) {
  const a = { dryRun: false, verbose: false };
  for (let i = 2; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--dry-run') a.dryRun = true;
    else if (v === '--verbose' || v === '-v') a.verbose = true;
    else if (v === '--help' || v === '-h') {
      console.log('Usage: node scripts/fetch-bda-auctions.mjs [--dry-run] [--verbose]');
      process.exit(0);
    }
  }
  return a;
}

// ---------- KMZ fetch + inflate ----------

// Build a CA pool = system roots + any CERTIFICATE blocks in our supplement.
// Node 18+ exposes tls.rootCertificates for the system/Mozilla set.
function buildCaPool() {
  const pool = [...tls.rootCertificates];
  if (existsSync(CA_BUNDLE)) {
    const pem = readFileSync(CA_BUNDLE, 'utf8');
    const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
    pool.push(...blocks);
  }
  return pool;
}

async function fetchKmz(url) {
  // Uses https.request() instead of global fetch(). Node's bundled fetch
  // (undici) ignores the classic `ca` option, and its `dispatcher` escape
  // hatch needs undici-the-package which isn't always available. The plain
  // https agent accepts our enriched CA pool directly and this is a single
  // GET anyway.
  const u = new URL(url);
  const ca = buildCaPool();
  return await new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: u.hostname,
        port: u.port || 443,
        path: u.pathname + (u.search || ''),
        method: 'GET',
        ca,
        headers: {
          'User-Agent': 'flatmap.cloud bda-auction-fetcher (github.com/midhunharikumar/site-viewer)',
          Accept: 'application/vnd.google-earth.kmz,application/octet-stream,*/*',
        },
      },
      (res) => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          res.resume();
          const loc = res.headers.location;
          if (!loc) return reject(new Error(`Redirect without location from ${url}`));
          return resolve(fetchKmz(new URL(loc, url).href));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`KMZ fetch failed: ${res.statusCode} ${res.statusMessage}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
            return reject(new Error(`KMZ fetch returned non-ZIP payload (first bytes ${buf.slice(0, 4).toString('hex')})`));
          }
          resolve(buf);
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    // Guard against a hung connection in cron contexts
    req.setTimeout(30_000, () => req.destroy(new Error('KMZ fetch timed out after 30s')));
    req.end();
  });
}

// Minimal ZIP reader: locate End-of-Central-Directory, walk central directory,
// pick the .kml entry, inflate its DEFLATE payload.
function extractKmlFromKmz(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('KMZ: End-of-Central-Directory not found');
  const cdCount = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);

  let p = cdOffset;
  let picked = null;
  for (let i = 0; i < cdCount; i++) {
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    if (!picked && /\.kml$/i.test(name)) {
      picked = { name, method, compSize, uncompSize, lho };
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  if (!picked) throw new Error('KMZ: no .kml entry in archive');

  const lh = picked.lho;
  const lhNameLen = buf.readUInt16LE(lh + 26);
  const lhExtraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + lhNameLen + lhExtraLen;
  const compressed = buf.slice(dataStart, dataStart + picked.compSize);

  let kml;
  if (picked.method === 0) kml = compressed.toString('utf8');
  else if (picked.method === 8) kml = inflateRawSync(compressed).toString('utf8');
  else throw new Error(`KMZ: unsupported compression method ${picked.method}`);
  return { name: picked.name, kml };
}

// ---------- KML -> records ----------

// XML in this feed is clean and stable (OGC KML 2.2, flat Document > Folder >
// Placemark). We don't need a full DOM -- targeted scans are robust here.
function parseKmlPlacemarks(kml) {
  const schemaMatch = kml.match(/<Schema[^>]*\bname="([^"]+)"/);
  const schemaName = schemaMatch ? schemaMatch[1] : null;

  // "bda_site_auction_details_1762026" -> batch id suffix
  let batchId = null;
  if (schemaName) {
    const m = schemaName.match(/_(\d{4,})$/);
    if (m) batchId = m[1];
  }

  const placemarks = [];
  const pmRe = /<Placemark\b[\s\S]*?<\/Placemark>/g;
  let pm;
  while ((pm = pmRe.exec(kml))) {
    const body = pm[0];
    const fields = {};
    const sdRe = /<SimpleData\s+name="([^"]+)">([\s\S]*?)<\/SimpleData>/g;
    let sd;
    while ((sd = sdRe.exec(body))) {
      fields[sd[1]] = decodeXml(sd[2].trim());
    }
    const coordMatch = body.match(/<coordinates>([\s\S]*?)<\/coordinates>/);
    let polygon = null;
    if (coordMatch) {
      polygon = coordMatch[1]
        .trim()
        .split(/\s+/)
        .map((t) => {
          const parts = t.split(',').map(parseFloat);
          // KML order: lon,lat,alt -- we store [lat,lng] for Leaflet convenience
          if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
            return [parts[1], parts[0]];
          }
          return null;
        })
        .filter(Boolean);
    }
    placemarks.push({ fields, polygon });
  }
  return { schemaName, batchId, placemarks };
}

function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// Centroid of a closed polygon [[lat,lng], ...]. For a plot-sized ring the
// simple vertex mean is accurate enough and robust to self-touching edges.
function polygonCentroid(poly) {
  if (!poly || poly.length === 0) return null;
  let sLat = 0, sLng = 0, n = 0;
  const closed = poly.length > 1 && poly[0][0] === poly[poly.length - 1][0] && poly[0][1] === poly[poly.length - 1][1];
  const end = closed ? poly.length - 1 : poly.length;
  for (let i = 0; i < end; i++) {
    sLat += poly[i][0];
    sLng += poly[i][1];
    n++;
  }
  if (!n) return null;
  return [sLat / n, sLng / n];
}

function round(x, digits = 6) {
  if (!Number.isFinite(x)) return null;
  const f = Math.pow(10, digits);
  return Math.round(x * f) / f;
}

function parseNum(s) {
  if (s == null) return null;
  // Some fields are literal formulas like "(4.95+5.1)/2" -- eval the safe ones
  const trimmed = String(s).trim();
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return parseFloat(trimmed);
  if (/^[\d\s+\-*/.()]+$/.test(trimmed)) {
    try {
      const v = Function(`"use strict"; return (${trimmed});`)();
      if (Number.isFinite(v)) return Math.round(v * 100) / 100;
    } catch {
      /* fall through */
    }
  }
  const m = trimmed.match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

function normalizeRecord(pm) {
  const f = pm.fields;
  const centroid = polygonCentroid(pm.polygon);
  // The Location field is a pre-computed centroid as "lat,lng" string
  let locLat = null, locLng = null;
  if (f.Location) {
    const [a, b] = f.Location.split(',').map((s) => parseFloat(s.trim()));
    if (Number.isFinite(a) && Number.isFinite(b)) {
      locLat = a;
      locLng = b;
    }
  }
  const lat = centroid ? centroid[0] : locLat;
  const lng = centroid ? centroid[1] : locLng;

  // Village Na is "<Layout name>, <Village/sublocality>"
  const vil = f['Village Na'] || '';
  let layout = vil, village = '';
  const commaIdx = vil.indexOf(',');
  if (commaIdx > 0) {
    layout = vil.slice(0, commaIdx).trim();
    village = vil.slice(commaIdx + 1).trim();
  }

  return {
    sl_no: parseInt(f['Sl. No.'], 10) || null,
    site_no: f['Site No.'] || null,
    layout,
    village,
    area_sqm: parseNum(f['Area in Sq']),
    dims_ew: parseNum(f['East-West']),
    dims_ns: parseNum(f['North-Sout']),
    lat: round(lat, 6),
    lng: round(lng, 6),
    layer_tag: f.LAYER || null,
    polygon: pm.polygon ? pm.polygon.map(([la, ln]) => [round(la, 6), round(ln, 6)]) : null,
  };
}

// ---------- main ----------

async function main() {
  const args = parseArgs(process.argv);

  console.log(`-> Fetching ${SOURCE_URL} ...`);
  const kmz = await fetchKmz(SOURCE_URL);
  console.log(`   ${kmz.length} bytes received`);

  const { name: kmlName, kml } = extractKmlFromKmz(kmz);
  console.log(`   Inflated ${kmlName}: ${kml.length} chars`);

  const { schemaName, batchId, placemarks } = parseKmlPlacemarks(kml);
  const sites = placemarks.map(normalizeRecord);
  console.log(`   Parsed ${sites.length} placemarks (schema="${schemaName}", batch_id=${batchId || 'unknown'})`);

  if (args.verbose) {
    for (const s of sites) {
      console.log(
        `     #${s.sl_no} site ${s.site_no} · ${s.layout} / ${s.village} · ${s.area_sqm} sqm @ ${s.lat},${s.lng}`
      );
    }
  }

  const byLayout = {};
  for (const s of sites) {
    if (!s.layout) continue;
    byLayout[s.layout] = (byLayout[s.layout] || 0) + 1;
  }

  const out = {
    meta: {
      source_portal: PORTAL_URL,
      source_feed: SOURCE_URL,
      kml_schema: schemaName,
      batch_id: batchId,
      count: sites.length,
      fetched_at: new Date().toISOString(),
      by_layout: byLayout,
      note: 'BDA residential sites up for e-auction. Each record represents one plot; polygon is the site boundary and lat/lng is the computed centroid. Replaced wholesale when BDA closes one auction and opens the next.',
    },
    sites,
  };

  if (args.dryRun) {
    console.log('-> Dry-run; not writing.');
    console.log(`   Top 10 layouts:`);
    Object.entries(byLayout)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .forEach(([k, n]) => console.log(`     ${n.toString().padStart(3)}  ${k}`));
    return;
  }

  let previous = null;
  if (existsSync(OUT)) {
    try { previous = JSON.parse(await readFile(OUT, 'utf8')); } catch { previous = null; }
  }
  const prevBatchId = previous?.meta?.batch_id;
  const prevSites = new Map((previous?.sites || []).map((s) => [s.site_no, s]));
  const nextSites = new Map(sites.map((s) => [s.site_no, s]));

  const added = sites.filter((s) => !prevSites.has(s.site_no));
  const removed = (previous?.sites || []).filter((s) => !nextSites.has(s.site_no));

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(out, null, 1) + '\n', 'utf8');
  console.log(`-> Wrote ${OUT} (${sites.length} sites, batch ${batchId || 'unknown'})`);

  if (prevBatchId && batchId && prevBatchId !== batchId && previous) {
    await mkdir(HISTORY_DIR, { recursive: true });
    const snap = join(HISTORY_DIR, `${prevBatchId}.json`);
    if (!existsSync(snap)) {
      await writeFile(snap, JSON.stringify(previous, null, 1) + '\n', 'utf8');
      console.log(`-> Snapshotted previous batch to ${snap}`);
    }
  }

  if (previous) {
    if (prevBatchId !== batchId) {
      console.log(`-> Batch rollover: ${prevBatchId || 'unknown'} -> ${batchId || 'unknown'}`);
    }
    console.log(`-> Diff vs previous: +${added.length} new, -${removed.length} removed`);
    added.slice(0, 20).forEach((s) => console.log(`     + ${s.site_no} · ${s.layout}`));
    removed.slice(0, 20).forEach((s) => console.log(`     - ${s.site_no} · ${s.layout}`));
  } else {
    console.log('-> First run -- no diff baseline yet.');
  }
}

main().catch((err) => {
  console.error('fetch-bda-auctions failed:', err.stack || err.message || err);
  process.exit(1);
});
