// Penyimpanan data: Redis (Upstash, via REST — tanpa SDK).
// Di Vercel, hubungkan lewat Storage → Marketplace → Upstash Redis (env KV_REST_API_URL / KV_REST_API_TOKEN, atau REDIS_URL).
// Saat dev lokal tanpa Redis, data disimpan di .devdata.json (HANYA untuk dev, tidak dipakai di Vercel).
const fs = require("fs");
const path = require("path");

let URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
let TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
// Integrasi Vercel Marketplace kadang hanya membuat REDIS_URL (rediss://default:TOKEN@HOST:6379).
// Pada Upstash, HOST = host REST dan password = token REST, jadi bisa diturunkan otomatis.
if ((!URL_ || !TOKEN) && process.env.REDIS_URL) {
  try { const u = new URL(process.env.REDIS_URL); if (u.hostname && u.password) { URL_ = "https://" + u.hostname; TOKEN = decodeURIComponent(u.password); } } catch {}
}
const ON_VERCEL = !!process.env.VERCEL;
const redisOn = !!(URL_ && TOKEN);
const devFallback = !redisOn && !ON_VERCEL;
const DEV_FILE = path.join(process.cwd(), ".devdata.json");

async function cmd(...args) {
  const r = await fetch(URL_, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(args) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error("Redis: " + (j.error || r.status));
  return j.result;
}

// ---- fallback dev ----
const dev = () => { try { return JSON.parse(fs.readFileSync(DEV_FILE, "utf8")); } catch { return {}; } };
const devSave = d => fs.writeFileSync(DEV_FILE, JSON.stringify(d));

function need() { if (!redisOn && !devFallback) throw Object.assign(new Error("Database belum terhubung. Tambahkan Upstash Redis di Vercel → Storage."), { http: 503 }); }

async function getJSON(key, fallback) {
  need();
  if (devFallback) return dev()[key] ?? fallback;
  const v = await cmd("GET", key);
  if (v == null) return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
}
async function setJSON(key, val) {
  need();
  if (devFallback) { const d = dev(); d[key] = val; return devSave(d); }
  await cmd("SET", key, JSON.stringify(val));
}
async function pushList(key, val) {
  need();
  if (devFallback) { const d = dev(); (d[key] = d[key] || []).unshift(val); return devSave(d); }
  await cmd("LPUSH", key, val); await cmd("LTRIM", key, 0, 999);
}
async function readList(key, n) {
  need();
  if (devFallback) return (dev()[key] || []).slice(0, n);
  return (await cmd("LRANGE", key, 0, n - 1)) || [];
}
// naikkan counter dengan kedaluwarsa (rate limit)
async function hit(key, ttlSec) {
  need();
  if (devFallback) { const d = dev(); const e = d[key]; const now = Date.now(); const cur = e && e.until > now ? e.n : 0; d[key] = { n: cur + 1, until: now + ttlSec * 1000 }; devSave(d); return cur + 1; }
  const n = await cmd("INCR", key); if (n === 1) await cmd("EXPIRE", key, ttlSec); return n;
}
async function count(key) {
  need();
  if (devFallback) { const e = dev()[key]; return e && e.until > Date.now() ? e.n : 0; }
  return Number(await cmd("GET", key)) || 0;
}
async function drop(key) {
  need();
  if (devFallback) { const d = dev(); delete d[key]; return devSave(d); }
  await cmd("DEL", key);
}

module.exports = { getJSON, setJSON, pushList, readList, hit, count, drop, status: { redis: redisOn || devFallback, devFallback } };
