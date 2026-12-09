# Toko Roblox — versi Vercel

QRIS GoPay otomatis (Midtrans) · Admin Panel · upload file free & paid · tema warna.

## ⚠ Baca dulu
- Paket **Vercel Hobby (gratis) hanya untuk penggunaan non-komersial**. Menjual produk termasuk komersial,
  jadi untuk toko sungguhan pakai paket **Pro**. Cek ketentuan terbaru di vercel.com/pricing.
- Pembayaran asli butuh akun **Midtrans** yang sudah disetujui. Mulai tes dengan Sandbox.

## Cara deploy (±10 menit)

### 1. Kirim project ke Vercel
Cara termudah: upload folder ini ke repository GitHub **private**, lalu di vercel.com → *Add New → Project* → pilih repo → *Deploy*.
(Atau lewat CLI: `npm i -g vercel`, `vercel login`, lalu `vercel --prod` di folder ini.)
Pengaturan build sudah ada di `vercel.json`, tidak perlu diubah.

### 2. Sambungkan penyimpanan (Project → Storage)
| Yang dibuat | Dipakai untuk | Catatan |
|---|---|---|
| **Blob** → akses **Private** | file produk, foto sampul, foto profil | centang **“Add a read-write token env var”** |
| **Upstash Redis** (Marketplace) | produk, pengaturan, pesanan | otomatis menambah env `KV_REST_API_URL` & `KV_REST_API_TOKEN` |

Pastikan keduanya terhubung ke environment **Production**.

### 3. Environment Variables (Project → Settings → Environment Variables)
| Nama | Isi |
|---|---|
| `ADMIN_PASSWORD` | password login /admin (panjang & unik) — **wajib** |
| `MIDTRANS_SERVER_KEY` | Server Key dari dashboard Midtrans — **wajib** |
| `MIDTRANS_PRODUCTION` | `false` (Sandbox) atau `true` (uang asli) |
| `DISCORD_WEBHOOK_URL` | opsional, notifikasi order ke channel admin |
| `SESSION_SECRET` | opsional, string acak panjang untuk cookie admin |
| `MAX_FILE_MB` | opsional, batas upload file (default 200) |

Setelah mengisi / menyambung storage → **Deployments → ⋯ → Redeploy**.

### 4. Midtrans
- Aktifkan **QRIS** di dashboard Midtrans.
- Settings → Configuration → **Payment Notification URL**: `https://DOMAIN-KAMU.vercel.app/api/midtrans/notify`

### 5. Pakai
Buka `https://DOMAIN-KAMU.vercel.app/admin` → login → isi produk, upload file, atur warna, profil, dan link.
Panel admin menampilkan peringatan kuning bila ada bagian yang belum tersambung.

## Cara kerja file
- File produk disimpan di Blob **private** (tidak punya URL publik). Pembeli hanya bisa mengunduh lewat order yang sudah lunas.
- Upload dari browser langsung ke Blob, jadi tidak terkena batas 4,5 MB fungsi Vercel.
- Download dialirkan lewat fungsi (maks. 60 detik) — untuk file sangat besar, pecah jadi beberapa file / zip lebih kecil.

## Dev lokal (opsional)
```
npm install
npm run build
npm run dev
```
Isi `.env` dari `.env.example`. Tanpa Redis, data disimpan di `.devdata.json` (hanya untuk dev). Upload file butuh `BLOB_READ_WRITE_TOKEN`
(`vercel env pull`) agar bisa menyentuh Blob asli.

## Struktur
- `public/` — halaman toko (`index.html`), admin (`admin.html`), bundel klien Blob (`blob-client.js`, hasil `npm run build`)
- `api/[...path].js` — seluruh endpoint API
- `lib/store.js` — akses Redis · `seed/products.json` — produk contoh pertama kali
