// Logika harga murni (tanpa I/O): diskon produk + voucher. Harga akhir tidak pernah di bawah MIN_PRICE.
const MIN_PRICE = 1000;
const CODE_RE = /^[A-Z0-9_-]{3,20}$/;
const normCode = c => String(c || "").trim().toUpperCase();
const cut = (type, value, price) => (type === "percent" ? Math.round(price * value / 100) : Math.round(value));

// Diskon produk: { discountType: "percent"|"amount"|"", discountValue, discountUntil(ms, 0=tanpa batas) }
function sale(p, now = Date.now()) {
  const list = Number(p.price) || 0;
  const none = { list, price: list, off: 0, label: "", until: 0 };
  if (p.type === "free" || !p.discountType || !(p.discountValue > 0)) return none;
  if (p.discountUntil && p.discountUntil <= now) return none; // sudah berakhir
  let off = Math.min(cut(p.discountType, p.discountValue, list), Math.max(0, list - MIN_PRICE));
  if (off <= 0) return none;
  return { list, price: list - off, off, label: p.discountType === "percent" ? `-${p.discountValue}%` : `-Rp ${off.toLocaleString("id-ID")}`, until: p.discountUntil || 0 };
}

// Cek voucher terhadap produk & harga (setelah diskon produk). used = jumlah pemakaian saat ini.
function checkVoucher(v, product, price, used, now = Date.now()) {
  if (!v || !v.active) return { ok: false, error: "Kode voucher tidak valid." };
  if (v.expires && v.expires <= now) return { ok: false, error: "Voucher sudah kedaluwarsa." };
  if (v.maxUses && used >= v.maxUses) return { ok: false, error: "Voucher sudah habis dipakai." };
  if (v.productIds?.length && !v.productIds.includes(String(product.id))) return { ok: false, error: "Voucher tidak berlaku untuk produk ini." };
  if (v.minPrice && price < v.minPrice) return { ok: false, error: `Voucher berlaku untuk pembelian minimal Rp ${v.minPrice.toLocaleString("id-ID")}.` };
  const off = Math.min(cut(v.type, v.value, price), Math.max(0, price - MIN_PRICE));
  if (off <= 0) return { ok: false, error: "Voucher tidak memberi potongan untuk produk ini." };
  return { ok: true, off, final: price - off };
}

module.exports = { MIN_PRICE, CODE_RE, normCode, sale, checkVoucher };
