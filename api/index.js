// Semua endpoint API toko (satu fungsi serverless Vercel).
// Data: Redis (lib/store.js) · File & gambar: Vercel Blob (private) · Pembayaran: Midtrans QRIS (GoPay)
const crypto = require("crypto");
const { Readable } = require("stream");
const store = require("../lib/store");

const SERVER_KEY = process.env.MIDTRANS_SERVER_KEY || "";
const IS_PROD = process.env.MIDTRANS_PRODUCTION === "true";
const MT = IS_PROD ? "https://api.midtrans.com" : "https://api.sandbox.midtrans.com";
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK_URL || "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB || 200);
const MAX_IMG_MB = 5;
const BLOB_ON = !!process.env.BLOB_READ_WRITE_TOKEN;
const SECRET = process.env.SESSION_SECRET || crypto.createHash("sha256").update("sess:" + ADMIN_PASSWORD).digest("hex");
const COOKIE_FLAGS = "HttpOnly; SameSite=Strict; Path=/" + (process.env.VERCEL ? "; Secure" : "");

// @vercel/blob dimuat saat dibutuhkan agar API non-upload tetap jalan walau Blob belum terhubung
const blob = () => require("@vercel/blob");

// ---------- util ----------
const fail = (msg, code = 400) => Object.assign(new Error(msg), { http: code });
const send = (res, code, data, headers = {}) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }); res.end(JSON.stringify(data)); };
async function readBody(req, limit = 1e6) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString() || "{}");
    if (typeof req.body === "string") return JSON.parse(req.body || "{}");
    return req.body;
  }
  return new Promise((ok, no) => {
    let s = ""; req.on("data", c => { s += c; if (s.length > limit) { req.destroy(); no(fail("Permintaan terlalu besar.", 413)); } });
    req.on("end", () => { try { ok(JSON.parse(s || "{}")); } catch { no(fail("JSON tidak valid.")); } });
    req.on("error", no);
  });
}
const str = (v, n) => String(v ?? "").trim().slice(0, n);
const HEX = /^#[0-9a-f]{6}$/i;
const IMG_RE = /^[a-f0-9]{24}\.(png|jpg|webp|gif)$/;
const FILE_RE = /^[a-f0-9]{24}\.(rbxm|rbxmx|rbxl|rbxlx|zip|rar|7z|lua|luau|txt|pdf)$/;
const IMG_MIME = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
const urlOrEmpty = v => { v = str(v, 300); if (!v) return ""; if (!/^https?:\/\/[^\s]+$/i.test(v)) throw fail("Link harus diawali http:// atau https://"); return v; };
const ip = req => (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "x").toString().split(",")[0].trim();

const mtAuth = "Basic " + Buffer.from(SERVER_KEY + ":").toString("base64");
const mt = async (method, url, data) => {
  const r = await fetch(MT + url, { method, headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: mtAuth }, body: data ? JSON.stringify(data) : undefined });
  return r.json();
};
async function notifyDiscord(text) {
  if (!DISCORD_WEBHOOK) return;
  try { await fetch(DISCORD_WEBHOOK, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: text }) }); } catch {}
}
function applyStatus(order, st) {
  const ts = st.transaction_status;
  if (ts === "settlement" || ts === "capture") { if (order.status !== "paid") { order.status = "paid"; order.paidAt = Date.now(); return true; } }
  else if (["expire", "cancel", "deny", "failure"].includes(ts)) order.status = "failed";
  return false;
}

// ---------- sesi admin (cookie bertanda tangan, tanpa memori server) ----------
const sign = exp => crypto.createHmac("sha256", SECRET).update(String(exp)).digest("hex");
const sha = s => crypto.createHash("sha256").update(String(s)).digest();
const getCookie = (req, k) => (req.headers.cookie || "").split(/;\s*/).map(x => x.split("=")).find(x => x[0] === k)?.[1];
function isAdmin(req) {
  if (!ADMIN_PASSWORD) return false;
  const t = getCookie(req, "adm"); if (!t) return false;
  const [exp, sig] = t.split("."); if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = sign(exp); return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
function requireAdmin(req) {
  if (!isAdmin(req)) throw fail("Belum login.", 401);
  if (req.method !== "GET" && req.headers["x-admin"] !== "1") throw fail("Permintaan tidak valid.", 403); // proteksi CSRF
}

// ---------- data ----------
const DEFAULT_SETTINGS = {
  storeName: "RBX Store", tagline: "Roblox systems marketplace",
  heroTitle: "Sistem Roblox premium,", heroAccent: "siap pakai.",
  heroSub: "Script, UI, dan sistem yang sudah dikonfigurasi di dalam game. Bayar pakai QRIS, file terbuka otomatis.",
  avatar: "", links: { discord: "", youtube: "", group: "", donate: "" },
  footer: "Bukan produk resmi Roblox Corporation. “Roblox” adalah merek dagang Roblox Corporation.",
  theme: { preset: "graphite", bg: "#0b0b0e", surface: "#131318", text: "#ececf1", accent: "#8b7cf6" }
};
async function getSettings() {
  const s = await store.getJSON("settings", {});
  return { ...DEFAULT_SETTINGS, ...s, links: { ...DEFAULT_SETTINGS.links, ...(s.links || {}) }, theme: { ...DEFAULT_SETTINGS.theme, ...(s.theme || {}) } };
}
async function getProducts() {
  let p = await store.getJSON("products", null);
  if (p === null) { // pertama kali: isi contoh produk
    p = require("../seed/products.json").map(x => ({ ...x, id: String(x.id), description: "", cover: "", file: "", fileName: "", published: true, featured: x.id === 1, createdAt: Date.now() }));
    await store.setJSON("products", p);
  }
  return p;
}

function cleanSettings(b, cur) {
  const t = b.theme || {}; const color = k => (HEX.test(t[k]) ? t[k] : cur.theme[k]);
  const out = {
    storeName: str(b.storeName, 40) || cur.storeName, tagline: str(b.tagline, 80),
    heroTitle: str(b.heroTitle, 80), heroAccent: str(b.heroAccent, 60), heroSub: str(b.heroSub, 240),
    avatar: IMG_RE.test(b.avatar || "") ? b.avatar : "",
    links: { discord: urlOrEmpty(b.links?.discord), youtube: urlOrEmpty(b.links?.youtube), group: urlOrEmpty(b.links?.group), donate: urlOrEmpty(b.links?.donate) },
    footer: str(b.footer, 200),
    theme: { preset: str(t.preset, 20) || "custom", bg: color("bg"), surface: color("surface"), text: color("text"), accent: color("accent") }
  };
  return [out, cur.avatar && cur.avatar !== out.avatar ? ["img/" + cur.avatar] : []];
}

function cleanProduct(b, old = {}) {
  const type = b.type === "free" ? "free" : "paid";
  let price = 0;
  if (type === "paid") { price = Math.round(Number(b.price)); if (!(price >= 1000 && price <= 100000000)) throw fail("Harga minimal Rp 1.000 dan maksimal Rp 100.000.000."); }
  const name = str(b.name, 80); if (!name) throw fail("Nama produk wajib diisi.");
  const features = (Array.isArray(b.features) ? b.features : String(b.features || "").split("\n")).map(x => str(x, 120)).filter(Boolean).slice(0, 30);
  const p = {
    id: old.id || (Date.now().toString(36) + crypto.randomBytes(2).toString("hex")),
    type, price, name, cat: str(b.cat, 30) || "Umum", short: str(b.short, 160), description: str(b.description, 4000), features,
    emoji: str(b.emoji, 4) || "📦",
    cover: IMG_RE.test(b.cover || "") ? b.cover : "",
    file: FILE_RE.test(b.file || "") ? b.file : "",
    fileName: str(b.fileName, 120),
    link: type === "free" ? urlOrEmpty(b.link) : "",
    featured: !!b.featured, isNew: !!b.isNew, published: b.published !== false, createdAt: old.createdAt || Date.now()
  };
  if (!p.file) p.fileName = "";
  const del = [];
  if (old.cover && old.cover !== p.cover) del.push("img/" + old.cover);
  if (old.file && old.file !== p.file) del.push("files/" + old.file);
  return [p, del];
}
const rmBlobs = async list => { if (!list.length || !BLOB_ON) return; try { await blob().del(list); } catch (e) { console.error("del blob:", e.message); } };

const publicProduct = p => {
  const { file, fileName, ...pub } = p;
  if (p.type === "free") pub.download = p.file ? `/api/free/${p.id}` : p.link || ""; else pub.available = !!p.file;
  return pub;
};

// ---------- kirim file dari Blob private ----------
async function streamBlob(res, pathname, headers) {
  if (!BLOB_ON) throw fail("Blob belum terhubung.", 503);
  const r = await blob().get(pathname, { access: "private" });
  if (!r || r.statusCode !== 200) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("File tidak ditemukan."); }
  res.writeHead(200, { "X-Content-Type-Options": "nosniff", ...headers });
  Readable.fromWeb(r.stream).pipe(res);
}
async function sendProductFile(res, p, allowLink) {
  if (allowLink && !p.file && /^https?:\/\//.test(p.link || "")) { res.writeHead(302, { Location: p.link }); return res.end(); }
  if (!p.file) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("File belum diunggah."); }
  const ext = p.file.split(".").pop();
  const dl = (p.fileName || p.name + "." + ext).replace(/[^\w.\- ]+/g, "_");
  return await streamBlob(res, "files/" + p.file, { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${dl}"`, "Cache-Control": "private, no-store" });
}

// ---------- router ----------
module.exports = async (req, res) => {
  const url = new URL(req.url, "http://x"); const P = url.pathname.replace(/\/+$/, ""), M = req.method;
  try {
    // ===== publik =====
    if (M === "GET" && P === "/api/settings") return send(res, 200, await getSettings(), { "Cache-Control": "no-cache" });
    if (M === "GET" && P === "/api/products") return send(res, 200, (await getProducts()).filter(p => p.published !== false).map(publicProduct), { "Cache-Control": "no-cache" });

    if (M === "GET" && P.startsWith("/api/img/")) { // gambar dari Blob private (sampul & foto profil)
      const n = P.split("/").pop();
      if (!IMG_RE.test(n)) { res.writeHead(404); return res.end("Not found"); }
      return await streamBlob(res, "img/" + n, { "Content-Type": IMG_MIME[n.split(".").pop()], "Cache-Control": "public, max-age=86400, immutable", "Content-Security-Policy": "default-src 'none'" });
    }

    if (M === "GET" && P.startsWith("/api/free/")) {
      const p = (await getProducts()).find(x => x.id === P.split("/").pop() && x.type === "free" && x.published !== false);
      if (!p) { res.writeHead(404); return res.end("Not found"); }
      return await sendProductFile(res, p, true);
    }

    if (M === "POST" && P === "/api/checkout") {
      if (!SERVER_KEY) return send(res, 500, { error: "Server belum dikonfigurasi (MIDTRANS_SERVER_KEY kosong)." });
      const { productId, discord } = await readBody(req);
      const p = (await getProducts()).find(x => x.id === String(productId) && x.type === "paid" && x.published !== false);
      const dc = str(discord, 40);
      if (!p) return send(res, 404, { error: "Produk tidak ditemukan." });
      if (!p.file) return send(res, 409, { error: "Produk ini belum tersedia." });
      if (dc.length < 2) return send(res, 400, { error: "Isi username Discord kamu." });
      if (await store.hit("rl:co:" + ip(req), 600) > 20) return send(res, 429, { error: "Terlalu banyak permintaan. Coba lagi nanti." });
      const orderId = "RBX-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex");
      const r = await mt("POST", "/v2/charge", {
        payment_type: "qris", qris: { acquirer: "gopay" },
        transaction_details: { order_id: orderId, gross_amount: p.price },
        item_details: [{ id: p.id, price: p.price, quantity: 1, name: p.name.slice(0, 50) }],
        custom_expiry: { expiry_duration: 15, unit: "minute" }
      });
      if (!["200", "201"].includes(String(r.status_code))) return send(res, 502, { error: r.status_message || "Gagal membuat QRIS." });
      const qrUrl = (r.actions || []).find(a => a.name === "generate-qr-code")?.url || "";
      const token = crypto.randomBytes(16).toString("hex");
      await store.setJSON("order:" + orderId, { orderId, token, productId: p.id, product: p.name, price: p.price, discord: dc, status: "pending", createdAt: Date.now() });
      await store.pushList("orders", orderId);
      notifyDiscord(`🕐 Order baru **${orderId}** — ${p.name} (Rp ${p.price.toLocaleString("id-ID")}) dari \`${dc}\` — menunggu pembayaran.`);
      return send(res, 200, { orderId, token, qrUrl, amount: p.price, expiresInMin: 15 });
    }

    if (M === "GET" && P.startsWith("/api/order/")) {
      const id = P.split("/").pop(); const o = await store.getJSON("order:" + id, null);
      if (!o || o.token !== url.searchParams.get("t")) return send(res, 404, { error: "Order tidak ditemukan." });
      if (o.status === "pending" && SERVER_KEY) {
        const st = await mt("GET", `/v2/${encodeURIComponent(id)}/status`);
        if (applyStatus(o, st)) { await store.setJSON("order:" + id, o); notifyDiscord(`✅ **${o.orderId}** LUNAS — ${o.product} — \`${o.discord}\``); }
        else if (o.status !== "pending") await store.setJSON("order:" + id, o);
      }
      const out = { status: o.status, product: o.product, amount: o.price };
      if (o.status === "paid") out.download = `/api/download/${id}?t=${o.token}`;
      return send(res, 200, out);
    }

    if (M === "GET" && P.startsWith("/api/download/")) {
      const id = P.split("/").pop(); const o = await store.getJSON("order:" + id, null);
      if (!o || o.token !== url.searchParams.get("t") || o.status !== "paid") { res.writeHead(403, { "Content-Type": "text/plain" }); return res.end("Belum lunas / tidak valid."); }
      const p = (await getProducts()).find(x => x.id === o.productId);
      if (!p) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Produk sudah dihapus. Hubungi admin di Discord."); }
      return await sendProductFile(res, p, false);
    }

    if (M === "POST" && P === "/api/midtrans/notify") {
      const n = await readBody(req);
      const sig = crypto.createHash("sha512").update(String(n.order_id) + n.status_code + n.gross_amount + SERVER_KEY).digest("hex");
      if (!SERVER_KEY || sig !== n.signature_key) return send(res, 403, { error: "bad signature" });
      const o = await store.getJSON("order:" + n.order_id, null);
      if (!o) return send(res, 404, { error: "unknown order" });
      const st = await mt("GET", `/v2/${encodeURIComponent(n.order_id)}/status`); // verifikasi ulang ke Midtrans
      if (applyStatus(o, st)) notifyDiscord(`✅ **${o.orderId}** LUNAS — ${o.product} — \`${o.discord}\``);
      await store.setJSON("order:" + n.order_id, o);
      return send(res, 200, { ok: true });
    }

    // ===== admin =====
    if (P === "/api/admin/login" && M === "POST") {
      if (!ADMIN_PASSWORD) return send(res, 503, { error: "ADMIN_PASSWORD belum diisi di Environment Variables." });
      const key = "rl:login:" + ip(req);
      if (await store.count(key) >= 5) return send(res, 429, { error: "Terlalu banyak percobaan. Coba lagi 15 menit lagi." });
      const { password } = await readBody(req, 1e4);
      if (!crypto.timingSafeEqual(sha(password), sha(ADMIN_PASSWORD))) { await store.hit(key, 900); return send(res, 401, { error: "Password salah." }); }
      await store.drop(key);
      const exp = Date.now() + 8 * 3600e3;
      return send(res, 200, { ok: true }, { "Set-Cookie": `adm=${exp}.${sign(exp)}; ${COOKIE_FLAGS}; Max-Age=28800` });
    }
    if (P === "/api/admin/logout" && M === "POST") return send(res, 200, { ok: true }, { "Set-Cookie": `adm=; ${COOKIE_FLAGS}; Max-Age=0` });
    if (P === "/api/admin/me" && M === "GET") return send(res, 200, { admin: isAdmin(req), configured: !!ADMIN_PASSWORD });

    // token upload langsung ke Blob. Callback "upload selesai" dari Vercel tidak membawa cookie, jadi
    // pengecekan admin hanya dilakukan saat token dibuat.
    if (P === "/api/admin/blob" && M === "POST") {
      if (!BLOB_ON) throw fail("Vercel Blob belum terhubung (BLOB_READ_WRITE_TOKEN kosong).", 503);
      const body = await readBody(req);
      const out = await require("@vercel/blob/client").handleUpload({
        body, request: req,
        onBeforeGenerateToken: async pathname => {
          if (!isAdmin(req)) throw new Error("Belum login.");
          const m = /^(img|files)\/(.+)$/.exec(pathname || "");
          if (!m || !(m[1] === "img" ? IMG_RE : FILE_RE).test(m[2])) throw new Error("Nama/tipe file tidak diizinkan.");
          return m[1] === "img"
            ? { allowedContentTypes: Object.values(IMG_MIME), maximumSizeInBytes: MAX_IMG_MB * 1048576, addRandomSuffix: false, allowOverwrite: false }
            : { maximumSizeInBytes: MAX_FILE_MB * 1048576, addRandomSuffix: false, allowOverwrite: false };
        },
        onUploadCompleted: async () => {}
      });
      return send(res, 200, out);
    }

    if (P.startsWith("/api/admin/")) {
      requireAdmin(req);
      if (P === "/api/admin/data" && M === "GET") return send(res, 200, {
        settings: await getSettings(), products: await getProducts(),
        midtrans: { configured: !!SERVER_KEY, production: IS_PROD },
        infra: { db: store.status.redis, blob: BLOB_ON, devFallback: store.status.devFallback },
        limits: { fileMB: MAX_FILE_MB, imageMB: MAX_IMG_MB }
      });
      if (P === "/api/admin/orders" && M === "GET") {
        const ids = await store.readList("orders", 200); const list = [];
        for (const id of ids) { const o = await store.getJSON("order:" + id, null); if (o) { const { token, ...rest } = o; list.push(rest); } }
        return send(res, 200, list);
      }
      if (P === "/api/admin/settings" && M === "PUT") {
        const [n, del] = cleanSettings(await readBody(req), await getSettings());
        await store.setJSON("settings", n); await rmBlobs(del); return send(res, 200, n);
      }
      if (P === "/api/admin/products" && M === "POST") {
        const b = await readBody(req); const list = await getProducts();
        const i = b.id ? list.findIndex(x => x.id === String(b.id)) : -1;
        const [p, del] = cleanProduct(b, i >= 0 ? list[i] : {});
        if (i >= 0) list[i] = p; else list.unshift(p);
        await store.setJSON("products", list); await rmBlobs(del); return send(res, 200, p);
      }
      if (P.startsWith("/api/admin/products/") && M === "DELETE") {
        const id = P.split("/").pop(); const list = await getProducts(); const p = list.find(x => x.id === id);
        if (!p) throw fail("Produk tidak ditemukan.", 404);
        await store.setJSON("products", list.filter(x => x.id !== id));
        await rmBlobs([p.cover && "img/" + p.cover, p.file && "files/" + p.file].filter(Boolean));
        return send(res, 200, { ok: true });
      }
      throw fail("Not found", 404);
    }

    res.writeHead(404, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Not found" }));
  } catch (e) {
    if (e.http) return send(res, e.http, { error: e.message });
    console.error(e); if (!res.headersSent) send(res, 500, { error: "Server error" });
  }
};
