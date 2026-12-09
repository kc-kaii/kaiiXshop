// Util QRIS (standar EMVCo / QRIS Indonesia): validasi QRIS statis milik toko dan
// ubah menjadi QRIS dengan nominal tetap (tag 54) + hitung ulang CRC16.

function crc16(s) { // CRC-16/CCITT-FALSE
  let c = 0xffff;
  for (let i = 0; i < s.length; i++) {
    c ^= s.charCodeAt(i) << 8;
    for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
  }
  return c.toString(16).toUpperCase().padStart(4, "0");
}

function parseTLV(s) { // -> [{tag, val}] atau null bila rusak
  const out = []; let i = 0;
  while (i < s.length) {
    if (i + 4 > s.length) return null;
    const tag = s.slice(i, i + 2), len = Number(s.slice(i + 2, i + 4));
    if (!/^\d{2}$/.test(tag) || !Number.isInteger(len) || i + 4 + len > s.length) return null;
    out.push({ tag, val: s.slice(i + 4, i + 4 + len) });
    i += 4 + len;
  }
  return out;
}

// Validasi QRIS statis. Mengembalikan { ok, error, name, city } (name = nama merchant dari QRIS).
function inspect(payload) {
  const s = String(payload || "").trim();
  if (!/^000201/.test(s)) return { ok: false, error: "Isi QRIS harus diawali 000201 (teks hasil baca QR)." };
  if (s.length < 60 || s.length > 600) return { ok: false, error: "Panjang QRIS tidak wajar." };
  if (s.slice(-8, -4) !== "6304") return { ok: false, error: "QRIS tidak berakhiran CRC (6304xxxx)." };
  if (crc16(s.slice(0, -4)) !== s.slice(-4).toUpperCase()) return { ok: false, error: "CRC QRIS tidak cocok — teks QRIS rusak/terpotong." };
  const t = parseTLV(s); if (!t) return { ok: false, error: "Struktur QRIS tidak valid." };
  const get = k => t.find(x => x.tag === k)?.val;
  if (get("54")) return { ok: false, error: "Ini QRIS dinamis (sudah ada nominal). Gunakan QRIS STATIS milik toko." };
  if (get("58") !== "ID") return { ok: false, error: "Bukan QRIS Indonesia (negara harus ID)." };
  return { ok: true, name: get("59") || "", city: get("60") || "" };
}

// QRIS statis -> QRIS nominal tetap. amount: bilangan bulat rupiah.
function withAmount(payload, amount) {
  const s = String(payload).trim();
  const i = inspect(s); if (!i.ok) throw new Error(i.error);
  amount = Math.round(Number(amount)); if (!(amount >= 1 && amount <= 99999999999)) throw new Error("Nominal tidak valid.");
  let body = s.slice(0, -8).replace("010211", "010212"); // 11 = statis, 12 = dinamis
  const a = String(amount); const tag54 = "54" + String(a.length).padStart(2, "0") + a;
  const at = body.indexOf("5802ID"); if (at < 0) throw new Error("Struktur QRIS tidak valid.");
  body = body.slice(0, at) + tag54 + body.slice(at) + "6304";
  return body + crc16(body);
}

module.exports = { crc16, inspect, withAmount };
