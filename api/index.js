// Semua endpoint API toko (satu fungsi serverless Vercel).
// Data: Redis (lib/store.js) · File & gambar: Vercel Blob (private) · Pembayaran: QRIS statis toko + kode unik
const crypto = require("crypto");
const { Readable } = require("stream");
const store = require("../lib/store");

const qris = require("../lib/qris");
const pricing = require("../lib/pricing");
const ORDER_MIN = 30;       // masa berlaku QRIS per pesanan (menit)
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

// webhook Discord: diisi admin di panel (disimpan di server, tidak pernah dikirim ke browser pembeli); env DISCORD_WEBHOOK_URL sebagai cadangan
const WEBHOOK_RE = /^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d{5,25}\/[\w-]{20,120}$/;
async function webhookUrl() { const c = await store.getJSON("paycfg", {}); return c.webhook || DISCORD_WEBHOOK; }
async function notifyDiscord(payload) {
  const hook = await webhookUrl(); if (!hook) return false;
  try { const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(typeof payload === "string" ? { content: payload } : payload) }); return r.ok; } catch { return false; }
}
const rpf = n => "Rp " + Number(n || 0).toLocaleString("id-ID");
function orderEmbed(o, title, color) {
  const f = (name, value, inline = true) => ({ name, value: String(value || "—").slice(0, 200), inline });
  return { embeds: [{ title, color, timestamp: new Date().toISOString(), footer: { text: "Kode: " + (o.pcode || o.orderId) },
    fields: [f("Kode pembelian", "`" + (o.pcode || o.orderId) + "`"), f("Produk", o.product), f("Bayar", `**${rpf(o.amount || o.price)}**` + (o.code ? ` (kode unik ${o.code})` : "")),
      f("Discord", "`" + o.discord + "`"), f("Username Roblox", o.roblox ? "`" + o.roblox + "`" : "—"), f("ID Group (lisensi)", o.groupId ? "`" + o.groupId + "`" : "—"),
      ...(o.voucher ? [f("Voucher", `${o.voucher} −${rpf(o.vOff)}`)] : []), ...(o.saleOff ? [f("Diskon produk", "−" + rpf(o.saleOff))] : [])] }] };
}
async function markPaid(o, via) {
  if (o.status === "paid") return false;
  if (o.voucherReleased) { await store.add("vuse:" + o.voucher, 1); o.voucherReleased = false; } // dikonfirmasi telat: pakai kembali jatah voucher
  o.status = "paid"; o.paidAt = Date.now(); o.via = via;
  await store.setJSON("order:" + o.orderId, o);
  if (o.kind === "robux") { const left = await store.add("robux:stock", -o.robux); if (left < 0) await store.add("robux:stock", -left); } // stok berkurang atomik saat lunas; tidak pernah negatif
  const e = orderEmbed(o, `✅ LUNAS — ${o.product}`, 0x2ecc71); e.content = `Kirim aset ke **${o.discord}** lewat DM. Lisensi: ${o.roblox ? "user " + o.roblox : ""}${o.roblox && o.groupId ? " / " : ""}${o.groupId ? "group " + o.groupId : ""}`;
  await notifyDiscord(e);
  return true;
}
// ---------- ulasan ----------
const maskName = s => { s = String(s || "").replace(/^@/, "").trim(); if (!s) return "Pembeli"; if (s.length <= 3) return s[0] + "**"; return s.slice(0, 2) + "*".repeat(Math.min(4, s.length - 3)) + s.slice(-1); };
const getReviews = () => store.getJSON("reviews", []);

// ---------- kode pembelian & riwayat ----------
const PC_ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // tanpa 0/O/1/I agar mudah dibaca
// kode pembelian: KAII-XXXX-XXXX-XXXX (12 karakter acak ≈ 60 bit). Kunci penyimpanan = 12 karakter tanpa prefiks.
const newPcode = () => { let s = ""; for (let i = 0; i < 12; i++) s += PC_ALPHA[crypto.randomInt(PC_ALPHA.length)]; return "KAII-" + s.slice(0, 4) + "-" + s.slice(4, 8) + "-" + s.slice(8); };
const pcodeKey = c => { let s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); if (s.startsWith("KAII") && s.length === 16) s = s.slice(4); return s; };
const nameKey = s => String(s || "").trim().replace(/^@/, "").toLowerCase().slice(0, 40);
// full = pencari membuktikan memegang kode pembelian → boleh melihat link download. Pencarian username saja hanya menampilkan daftar.
function historyView(o, full) {
  const expired = o.status === "pending" && Date.now() - o.createdAt > ORDER_MIN * 60e3;
  const v = { code: full ? o.pcode : (o.pcode ? o.pcode.slice(0, 9) + "-••••-••••" : "—"), product: o.product, amount: o.amount || o.price, status: expired ? "expired" : o.status, createdAt: o.createdAt, paidAt: o.paidAt || 0, voucher: o.voucher || "", kind: o.kind || "asset" };
  if (full) { v.roblox = o.roblox || ""; v.groupId = o.groupId || ""; if (o.status === "paid") { v.orderId = o.orderId; v.token = o.token; v.reviewed = !!o.reviewed; } }
  return v;
}

// ---------- voucher ----------
const getVouchers = () => store.getJSON("vouchers", []);
// harga akhir = harga produk (setelah diskon) − voucher. Mengembalikan { error } bila voucher tidak bisa dipakai.
async function quote(p, rawCode) {
  const s = pricing.sale(p); const out = { list: s.list, saleOff: s.off, price: s.price, voucher: "", vOff: 0, vMax: 0, final: s.price };
  const code = pricing.normCode(rawCode); if (!code) return out;
  const v = (await getVouchers()).find(x => x.code === code);
  const c = pricing.checkVoucher(v, p, s.price, v ? await voucherUsed(code) : 0);
  if (!c.ok) return { ...out, error: c.error };
  return { ...out, voucher: code, vOff: c.off, vMax: v.maxUses, final: c.final };
}
const voucherUsed = code => store.add("vuse:" + code, 0);
// Pesanan kedaluwarsa yang belum dibayar mengembalikan jatah pemakaian voucher-nya (sekali saja).
async function releaseVoucher(o) {
  if (!o.voucher || o.voucherReleased || o.status !== "pending" || Date.now() - o.createdAt <= ORDER_MIN * 60e3) return false;
  await store.add("vuse:" + o.voucher, -1); o.voucherReleased = true; await store.setJSON("order:" + o.orderId, o); return true;
}
function cleanVoucher(b) {
  const code = pricing.normCode(b.code); if (!pricing.CODE_RE.test(code)) throw fail("Kode 3–20 karakter: huruf A–Z, angka, - atau _.");
  const type = b.type === "amount" ? "amount" : "percent"; const value = Math.round(Number(b.value));
  if (type === "percent" && !(value >= 1 && value <= 90)) throw fail("Persen potongan harus 1–90.");
  if (type === "amount" && !(value >= 1000 && value <= 10000000)) throw fail("Potongan nominal Rp 1.000–10.000.000.");
  const maxUses = Math.round(Number(b.maxUses) || 0); if (maxUses < 0 || maxUses > 100000) throw fail("Batas pemakaian 0–100.000 (0 = tanpa batas).");
  const minPrice = Math.round(Number(b.minPrice) || 0); if (minPrice < 0 || minPrice > 100000000) throw fail("Minimal belanja tidak valid.");
  const expires = Math.round(Number(b.expires) || 0); if (expires < 0) throw fail("Tanggal berakhir tidak valid.");
  const productIds = (Array.isArray(b.productIds) ? b.productIds : []).map(x => str(x, 40)).filter(Boolean).slice(0, 50);
  return { code, type, value, maxUses, minPrice, expires, productIds, active: b.active !== false, note: str(b.note, 80) };
}

const getPay = async () => { const c = await store.getJSON("paycfg", {}); return { qris: c.qris || "", webhook: c.webhook || "" }; };
// ---------- Top Up Robux ----------
const getRobux = async () => { const c = await store.getJSON("robux", {}); const n = (v, d, lo, hi) => Math.min(hi, Math.max(lo, Math.floor(Number(v)) || d));
  const stock = Math.max(0, await store.add("robux:stock", 0)); // dibaca lewat penghitung atomik, bukan field JSON
  return { enabled: !!c.enabled, price: n(c.price, 132, 1, 10000), stock, min: n(c.min, 10, 1, 1e6), max: n(c.max, 5000, 1, 1e6) }; };
async function robloxProfile(name) { // users.roblox.com + thumbnails.roblox.com (publik, tanpa login)
  try {
    const r = await fetch("https://users.roblox.com/v1/usernames/users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }), signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw fail("Roblox sedang tidak bisa dihubungi, coba lagi.", 503);
    const u = (await r.json()).data?.[0]; if (!u) return null;
    let avatar = ""; try { const t = await (await fetch(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${u.id}&size=150x150&format=Png&isCircular=false`, { signal: AbortSignal.timeout(6000) })).json(); avatar = /^https:\/\/[\w.-]+\.rbxcdn\.com\//.test(t.data?.[0]?.imageUrl || "") ? t.data[0].imageUrl : ""; } catch {}
    return { id: u.id, name: u.name, displayName: u.displayName, avatar };
  } catch (e) { if (e.status) throw e; throw fail("Roblox sedang tidak bisa dihubungi, coba lagi.", 503); }
}
// lisensi: pembeli wajib mengisi username Roblox ATAU ID group (boleh keduanya)
function cleanLicense(b) {
  let roblox = str(b.roblox, 40).replace(/^@/, ""), groupId = str(b.groupId, 200).replace(/\s+/g, "");
  const m = groupId.match(/(?:groups|communities)\/(\d{1,12})(?:\D|$)/i); if (m) groupId = m[1]; // tempel link group/komunitas → ambil ID-nya
  if (!roblox && !groupId) throw fail("Isi username Roblox atau ID group untuk lisensi.");
  if (roblox && !/^[A-Za-z0-9_]{3,20}$/.test(roblox)) throw fail("Username Roblox 3–20 karakter: huruf, angka, atau _.");
  if (groupId && !/^\d{1,12}$/.test(groupId)) throw fail("ID group hanya angka (contoh: 1234567).");
  return { roblox, groupId };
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
  contact: { server: "https://discord.gg/gBRcpt7Xm9", user: "kaii_ajaa" }, // tujuan DM setelah beli aset premium
  footer: "Bukan produk resmi Roblox Corporation. “Roblox” adalah merek dagang Roblox Corporation.",
  theme: { preset: "graphite", bg: "#0b0b0e", surface: "#131318", text: "#ececf1", accent: "#8b7cf6" }
};
async function getSettings() {
  const s = await store.getJSON("settings", {});
  return { ...DEFAULT_SETTINGS, ...s, links: { ...DEFAULT_SETTINGS.links, ...(s.links || {}) }, contact: { ...DEFAULT_SETTINGS.contact, ...(s.contact || {}) }, theme: { ...DEFAULT_SETTINGS.theme, ...(s.theme || {}) } };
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
    contact: { server: urlOrEmpty(b.contact?.server) || cur.contact.server, user: str(b.contact?.user, 40).replace(/^@/, "") || cur.contact.user },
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
  // diskon produk (opsional, hanya produk berbayar)
  let discountType = "", discountValue = 0, discountUntil = 0;
  if (type === "paid" && (b.discountType === "percent" || b.discountType === "amount") && Number(b.discountValue) > 0) {
    discountType = b.discountType; discountValue = Math.round(Number(b.discountValue));
    if (discountType === "percent" && !(discountValue >= 1 && discountValue <= 90)) throw fail("Diskon persen harus 1–90.");
    if (discountType === "amount" && !(discountValue >= 1 && discountValue <= price - pricing.MIN_PRICE)) throw fail("Potongan nominal harus lebih kecil dari harga (sisa minimal Rp 1.000).");
    discountUntil = Math.round(Number(b.discountUntil) || 0); if (discountUntil < 0) discountUntil = 0;
  }
  const features = (Array.isArray(b.features) ? b.features : String(b.features || "").split("\n")).map(x => str(x, 120)).filter(Boolean).slice(0, 30);
  const p = {
    id: old.id || (Date.now().toString(36) + crypto.randomBytes(2).toString("hex")),
    type, price, discountType, discountValue, discountUntil, name, cat: str(b.cat, 30) || "Umum", short: str(b.short, 160), description: str(b.description, 4000), features,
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
  if (p.type === "paid") { const s = pricing.sale(p); pub.finalPrice = s.price; pub.saleLabel = s.label; pub.saleUntil = s.until; }
  if (p.type === "free") pub.download = p.file ? `/api/free/${p.id}` : p.link || ""; else pub.available = true;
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
      const cfg = await getPay();
      if (!cfg.qris) return send(res, 503, { error: "Pembayaran belum diaktifkan admin. Hubungi admin di Discord." });
      const body = await readBody(req); const { productId, discord, voucher } = body;
      const p = (await getProducts()).find(x => x.id === String(productId) && x.type === "paid" && x.published !== false);
      const dc = str(discord, 40);
      if (!p) return send(res, 404, { error: "Produk tidak ditemukan." });
      if (dc.length < 2) return send(res, 400, { error: "Isi username Discord kamu." });
      const lic = cleanLicense(body);
      if (await store.hit("rl:co:" + ip(req), 600) > 20) return send(res, 429, { error: "Terlalu banyak permintaan. Coba lagi nanti." });
      const q = await quote(p, voucher); // harga dihitung ulang di server (diskon produk + voucher)
      if (q.error) return send(res, 400, { error: q.error });
      // kode unik 1–999 ditambahkan ke harga supaya tiap pesanan punya nominal berbeda → mudah dicocokkan dengan notifikasi uang masuk
      let code = 0, amount = 0;
      for (let i = 0; i < 40 && !code; i++) {
        const c = 1 + crypto.randomInt(999);
        if (await store.hit("amt:" + (q.final + c), ORDER_MIN * 60 + 120) === 1) { code = c; amount = q.final + c; }
      }
      if (!code) return send(res, 503, { error: "Sedang ramai, coba lagi sebentar." });
      let dynamic; try { dynamic = qris.withAmount(cfg.qris, amount); } catch (e) { return send(res, 503, { error: "QRIS toko belum valid. Hubungi admin." }); }
      const svg = await require("qrcode").toString(dynamic, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
      const orderId = "RBX-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex");
      const token = crypto.randomBytes(16).toString("hex");
      if (q.voucher) { // jatah voucher diambil secara atomik; bila habis di saat bersamaan, batalkan
        const n = await store.add("vuse:" + q.voucher, 1);
        if (q.vMax && n > q.vMax) { await store.add("vuse:" + q.voucher, -1); return send(res, 409, { error: "Voucher sudah habis dipakai." }); }
      }
      let pcode = ""; for (let i = 0; i < 8 && !pcode; i++) { const c = newPcode(); if (!(await store.getJSON("ocode:" + pcodeKey(c), null))) pcode = c; }
      if (!pcode) throw fail("Gagal membuat kode pembelian, coba lagi.", 503);
      await store.setJSON("ocode:" + pcodeKey(pcode), orderId); await store.pushList("ou:" + nameKey(dc), orderId);
      await store.setJSON("order:" + orderId, { orderId, token, pcode, roblox: lic.roblox, groupId: lic.groupId, productId: p.id, product: p.name, list: q.list, saleOff: q.saleOff, voucher: q.voucher, vOff: q.vOff, price: q.final, code, amount, discord: dc, status: "pending", createdAt: Date.now() });
      await store.pushList("orders", orderId);
      const ne = orderEmbed({ pcode, product: p.name, amount, code, discord: dc, roblox: lic.roblox, groupId: lic.groupId, voucher: q.voucher, vOff: q.vOff, saleOff: q.saleOff, orderId }, `🕐 Pesanan baru — ${p.name}`, 0xf1c40f);
      ne.content = "Menunggu pembayaran. Cek GoPay Merchant, lalu konfirmasi di /admin → Pesanan.";
      await notifyDiscord(ne);
      return send(res, 200, { orderId, pcode, token, qr: "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64"), amount, base: q.final, list: q.list, saleOff: q.saleOff, voucher: q.voucher, vOff: q.vOff, code, expiresInMin: ORDER_MIN });
    }

    // ===== Top Up Robux (stok & harga diisi admin; Robux dikirim manual oleh admin) =====
    if (M === "GET" && P === "/api/robux") { const r = await getRobux(); return send(res, 200, { enabled: r.enabled, price: r.price, stock: r.stock, min: r.min, max: Math.min(r.max, r.stock) }, { "Cache-Control": "no-cache" }); }
    if (M === "GET" && P === "/api/roblox/user") { // cek profil Roblox otomatis (data publik)
      if (await store.hit("rl:ru:" + ip(req), 600) > 60) return send(res, 429, { error: "Terlalu banyak pengecekan. Coba lagi nanti." });
      const u = str(url.searchParams.get("username"), 40);
      if (!/^[A-Za-z0-9_]{3,20}$/.test(u)) return send(res, 400, { error: "Username Roblox tidak valid." });
      const prof = await robloxProfile(u); if (!prof) return send(res, 404, { error: "Username tidak ditemukan." });
      return send(res, 200, prof);
    }
    if (M === "POST" && P === "/api/robux/checkout") {
      const cfg = await getPay(), rx = await getRobux();
      if (!cfg.qris) return send(res, 503, { error: "Pembayaran belum diaktifkan admin. Hubungi admin di Discord." });
      if (!rx.enabled) return send(res, 503, { error: "Top up Robux sedang tutup." });
      const b = await readBody(req, 3e3);
      const amountR = Math.floor(Number(b.amount)), dc = str(b.discord, 40).replace(/^@/, "");
      const age = b.age === "18+" ? "18+" : b.age === "under18" ? "Di bawah 18" : "";
      if (!/^[A-Za-z0-9_]{3,20}$/.test(str(b.username, 40))) return send(res, 400, { error: "Username Roblox tidak valid." });
      if (!(amountR >= rx.min && amountR <= rx.max)) return send(res, 400, { error: `Jumlah Robux ${rx.min}–${rx.max}.` });
      if (amountR > rx.stock) return send(res, 409, { error: "Stok Robux tidak cukup." });
      if (dc.length < 2) return send(res, 400, { error: "Isi username Discord kamu." });
      if (!age) return send(res, 400, { error: "Pilih umur akun Roblox." });
      if (await store.hit("rl:rc:" + ip(req), 600) > 20) return send(res, 429, { error: "Terlalu banyak permintaan. Coba lagi nanti." });
      const prof = await robloxProfile(str(b.username, 40)); if (!prof) return send(res, 404, { error: "Username Roblox tidak ditemukan." });
      const base = amountR * rx.price;
      let code = 0, amount = 0;
      for (let i = 0; i < 40 && !code; i++) { const c = 1 + crypto.randomInt(999); if (await store.hit("amt:" + (base + c), ORDER_MIN * 60 + 120) === 1) { code = c; amount = base + c; } }
      if (!code) return send(res, 503, { error: "Sedang ramai, coba lagi sebentar." });
      let dynamic; try { dynamic = qris.withAmount(cfg.qris, amount); } catch { return send(res, 503, { error: "QRIS toko belum valid. Hubungi admin." }); }
      const svg = await require("qrcode").toString(dynamic, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
      const orderId = "RBX-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex"), token = crypto.randomBytes(16).toString("hex");
      let pcode = ""; for (let i = 0; i < 8 && !pcode; i++) { const c = newPcode(); if (!(await store.getJSON("ocode:" + pcodeKey(c), null))) pcode = c; }
      if (!pcode) throw fail("Gagal membuat kode pembelian, coba lagi.", 503);
      await store.setJSON("ocode:" + pcodeKey(pcode), orderId); await store.pushList("ou:" + nameKey(prof.name), orderId); if (nameKey(dc) !== nameKey(prof.name)) await store.pushList("ou:" + nameKey(dc), orderId);
      const o = { orderId, token, pcode, kind: "robux", robloxId: prof.id, roblox: prof.name, groupId: "", robux: amountR, age, productId: "robux", product: `${amountR.toLocaleString("id-ID")} Robux`, list: base, price: base, code, amount, discord: dc, status: "pending", createdAt: Date.now() };
      await store.setJSON("order:" + orderId, o); await store.pushList("orders", orderId);
      const ne = orderEmbed(o, `🕐 Top up Robux — ${o.product}`, 0xf1c40f); ne.embeds[0].fields.push({ name: "Umur akun", value: age, inline: true });
      ne.content = "Menunggu pembayaran. Cek GoPay Merchant, lalu konfirmasi di /admin → Pesanan."; await notifyDiscord(ne);
      return send(res, 200, { orderId, pcode, token, qr: "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64"), amount, base, list: base, saleOff: 0, voucher: "", vOff: 0, code, expiresInMin: ORDER_MIN });
    }

    if (M === "POST" && P === "/api/history") { // riwayat pembelian: pakai kode pembelian ATAU username Discord
      const b = await readBody(req, 2e3); const raw = pcodeKey(b.code), uname = nameKey(b.username);
      if (await store.hit("rl:hi:" + ip(req), 600) > 30) return send(res, 429, { error: "Terlalu banyak percobaan. Coba lagi nanti." });
      if (raw) { // kode pembelian (12 karakter acak, ±60 bit) — hanya ini yang membuka link download
        if (raw.length !== 12) return send(res, 400, { error: "Format kode pembelian: KAII-XXXX-XXXX-XXXX." });
        const id = await store.getJSON("ocode:" + raw, null);
        const o = id ? await store.getJSON("order:" + id, null) : null;
        if (!o || (uname && nameKey(o.discord) !== uname)) return send(res, 404, { error: "Pembelian tidak ditemukan. Periksa kode dan username-nya." });
        await releaseVoucher(o);
        return send(res, 200, { mode: "code", orders: [historyView(o, true)] });
      }
      if (uname.length < 2) return send(res, 400, { error: "Isi username Discord atau kode pembelian." });
      const ids = await store.readList("ou:" + uname, 50), orders = [];
      for (const id of ids) { const o = await store.getJSON("order:" + id, null); if (o) { await releaseVoucher(o); orders.push(historyView(o, false)); } }
      if (!orders.length) return send(res, 404, { error: "Belum ada pembelian untuk username ini." });
      return send(res, 200, { mode: "username", orders });
    }

    if (M === "POST" && P === "/api/voucher/check") { // pratinjau potongan di halaman produk (checkout tetap menghitung ulang)
      const { productId, code } = await readBody(req, 2e3);
      if (await store.hit("rl:vc:" + ip(req), 600) > 30) return send(res, 429, { error: "Terlalu banyak percobaan. Coba lagi nanti." });
      const p = (await getProducts()).find(x => x.id === String(productId) && x.type === "paid" && x.published !== false);
      if (!p) return send(res, 404, { error: "Produk tidak ditemukan." });
      if (!pricing.normCode(code)) return send(res, 400, { error: "Masukkan kode voucher." });
      const q = await quote(p, code); if (q.error) return send(res, 400, { error: q.error });
      return send(res, 200, { code: q.voucher, off: q.vOff, price: q.price, final: q.final });
    }

    if (M === "GET" && P.startsWith("/api/order/")) {
      const id = P.split("/").pop(); const o = await store.getJSON("order:" + id, null);
      if (!o || o.token !== url.searchParams.get("t")) return send(res, 404, { error: "Order tidak ditemukan." });
      await releaseVoucher(o);
      const expired = o.status === "pending" && Date.now() - o.createdAt > ORDER_MIN * 60e3;
      const out = { status: expired ? "expired" : o.status, product: o.product, amount: o.amount || o.price, reviewed: !!o.reviewed };
      out.kind = o.kind || "asset"; out.pcode = o.pcode || ""; out.roblox = o.roblox || ""; out.groupId = o.groupId || "";
      return send(res, 200, out); // aset premium dikirim lewat DM Discord (lihat settings.contact), bukan unduhan
    }

    if (M === "GET" && P === "/api/reviews") { // ulasan publik (nama disamarkan)
      const all = await getReviews();
      const avg = all.length ? Math.round(all.reduce((a, r) => a + r.rating, 0) / all.length * 10) / 10 : 0;
      const items = all.slice(0, 30).map(r => ({ name: maskName(r.name), rating: r.rating, comment: r.comment, product: r.product, at: r.at }));
      return send(res, 200, { count: all.length, avg, items }, { "Cache-Control": "no-cache" });
    }

    if (M === "POST" && P === "/api/review") { // hanya pesanan lunas, satu ulasan per pesanan
      const b = await readBody(req, 5e3);
      const o = await store.getJSON("order:" + str(b.orderId, 60), null);
      if (!o || o.token !== b.token) return send(res, 404, { error: "Pesanan tidak ditemukan." });
      if (o.status !== "paid") return send(res, 403, { error: "Rating bisa diberikan setelah pembayaran lunas." });
      if (o.reviewed) return send(res, 409, { error: "Kamu sudah memberi rating untuk pesanan ini." });
      const rating = Math.round(Number(b.rating));
      if (!(rating >= 1 && rating <= 5)) return send(res, 400, { error: "Pilih 1 sampai 5 bintang." });
      if (await store.hit("rl:rv:" + ip(req), 3600) > 20) return send(res, 429, { error: "Terlalu banyak permintaan. Coba lagi nanti." });
      const comment = str(b.comment, 300).replace(/\s+/g, " ");
      const r = { id: crypto.randomBytes(6).toString("hex"), orderId: o.orderId, name: o.discord, product: o.product, productId: o.productId, rating, comment, at: Date.now() };
      const all = await getReviews(); all.unshift(r);
      await store.setJSON("reviews", all.slice(0, 300));
      o.reviewed = true; await store.setJSON("order:" + o.orderId, o);
      await notifyDiscord(`⭐ Rating ${"★".repeat(rating)}${"☆".repeat(5 - rating)} untuk **${o.product}** dari \`${o.discord}\`${comment ? ` — "${comment}"` : ""}`);
      return send(res, 200, { ok: true });
    }

    if (M === "GET" && P.startsWith("/api/download/")) { // aset premium tidak diunduh dari web; dikirim admin lewat DM Discord
      res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Aset premium dikirim lewat DM Discord. Buka halaman Riwayat untuk petunjuknya.");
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
        pay: { configured: !!(await getPay()).qris, webhook: !!(await getPay()).webhook || !!DISCORD_WEBHOOK },
        infra: { db: store.status.redis, blob: BLOB_ON, devFallback: store.status.devFallback },
        limits: { fileMB: MAX_FILE_MB, imageMB: MAX_IMG_MB }
      });
      if (P === "/api/admin/orders" && M === "GET") {
        const ids = await store.readList("orders", 200); const list = [];
        for (const id of ids) { const o = await store.getJSON("order:" + id, null); if (o) { await releaseVoucher(o); const { token, ...rest } = o; list.push(rest); } }
        return send(res, 200, list);
      }
      if (P === "/api/admin/pay" && M === "GET") { // QRIS tidak dikirim balik; hanya status + nama merchant hasil baca
        const c = await getPay(); const i = c.qris ? qris.inspect(c.qris) : null;
        return send(res, 200, { configured: !!c.qris, name: i?.name || "", city: i?.city || "", valid: i ? i.ok : false });
      }
      if (P === "/api/admin/pay" && M === "PUT") {
        const { qris: raw } = await readBody(req, 5e3); const v = String(raw || "").trim();
        if (!v) { await store.setJSON("paycfg", {}); return send(res, 200, { configured: false }); }
        const i = qris.inspect(v); if (!i.ok) throw fail(i.error);
        await store.setJSON("paycfg", { qris: v });
        return send(res, 200, { configured: true, name: i.name, city: i.city, valid: true });
      }
      if (P === "/api/admin/robux" && M === "GET") return send(res, 200, await getRobux());
      if (P === "/api/admin/robux" && M === "PUT") {
        const b = await readBody(req, 1e3); const n = (v, lo, hi, nm) => { const x = Math.floor(Number(v)); if (!(x >= lo && x <= hi)) throw fail(`${nm} harus ${lo}–${hi}.`); return x; };
        const stock = n(b.stock, 0, 1e9, "Stok");
        const c = { enabled: !!b.enabled, price: n(b.price, 1, 10000, "Harga per Robux"), min: n(b.min, 1, 1e6, "Minimal"), max: n(b.max, 1, 1e6, "Maksimal") };
        if (c.min > c.max) throw fail("Minimal tidak boleh lebih besar dari maksimal.");
        await store.setJSON("robux", c); await store.setNum("robux:stock", stock); // stok disetel mutlak, terpisah dari field lain
        return send(res, 200, { ...c, stock });
      }
      if (P === "/api/admin/webhook" && M === "GET") { const w = (await getPay()).webhook; return send(res, 200, { configured: !!w, env: !w && !!DISCORD_WEBHOOK, hint: w ? "…" + w.slice(-6) : "" }); }
      if (P === "/api/admin/webhook" && M === "PUT") { // URL webhook disimpan di server dan tidak pernah dikirim balik utuh
        const { url: raw } = await readBody(req, 2e3); const v = String(raw || "").trim(); const c = await store.getJSON("paycfg", {});
        if (v && !WEBHOOK_RE.test(v)) throw fail("URL webhook tidak valid. Contoh: https://discord.com/api/webhooks/123.../abc...");
        if (v) c.webhook = v; else delete c.webhook;
        await store.setJSON("paycfg", c); return send(res, 200, { configured: !!v });
      }
      if (P === "/api/admin/webhook/test" && M === "POST") {
        const ok = await notifyDiscord({ content: "✅ Tes webhook dari panel admin berhasil. Notifikasi pesanan & pembayaran akan masuk ke channel ini." });
        return send(res, ok ? 200 : 502, ok ? { ok: true } : { error: "Gagal mengirim. Periksa URL webhook (atau webhook sudah dihapus di Discord)." });
      }
      if (P.startsWith("/api/admin/orders/") && P.endsWith("/confirm") && M === "POST") {
        const id = P.split("/")[4]; const o = await store.getJSON("order:" + id, null);
        if (!o) throw fail("Pesanan tidak ditemukan.", 404);
        await markPaid(o, "admin");
        return send(res, 200, { ok: true, status: o.status });
      }
      if (P === "/api/admin/vouchers" && M === "GET") {
        const list = await getVouchers(); const out = [];
        for (const v of list) out.push({ ...v, used: Math.max(0, await voucherUsed(v.code)) });
        return send(res, 200, out);
      }
      if (P === "/api/admin/vouchers" && M === "POST") { // buat baru / ubah (kode sama = ubah; jumlah pemakaian tetap)
        const v = cleanVoucher(await readBody(req, 5e3)); const list = await getVouchers();
        const i = list.findIndex(x => x.code === v.code);
        if (i >= 0) list[i] = { ...v, createdAt: list[i].createdAt }; else { if (list.length >= 200) throw fail("Maksimal 200 voucher."); list.unshift({ ...v, createdAt: Date.now() }); }
        await store.setJSON("vouchers", list); return send(res, 200, { ok: true, code: v.code });
      }
      if (P.startsWith("/api/admin/vouchers/") && M === "DELETE") {
        const code = pricing.normCode(decodeURIComponent(P.split("/").pop())); const list = await getVouchers();
        if (!list.some(x => x.code === code)) throw fail("Voucher tidak ditemukan.", 404);
        await store.setJSON("vouchers", list.filter(x => x.code !== code)); await store.drop("vuse:" + code); return send(res, 200, { ok: true });
      }
      if (P === "/api/admin/reviews" && M === "GET") return send(res, 200, await getReviews());
      if (P.startsWith("/api/admin/reviews/") && M === "DELETE") {
        const id = P.split("/").pop(); const all = await getReviews();
        if (!all.some(r => r.id === id)) throw fail("Ulasan tidak ditemukan.", 404);
        await store.setJSON("reviews", all.filter(r => r.id !== id)); return send(res, 200, { ok: true });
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
