# Toko Roblox — versi Vercel

QRIS GoPay Merchant milik sendiri (kode unik + konfirmasi di admin) · Admin Panel · upload file free & paid · tema warna.

## ⚠ Baca dulu
- Paket **Vercel Hobby (gratis) hanya untuk penggunaan non-komersial**. Menjual produk termasuk komersial,
  jadi untuk toko sungguhan pakai paket **Pro**. Cek ketentuan terbaru di vercel.com/pricing.
- Uang masuk **langsung ke GoPay Merchant-mu**. Website tidak bisa membaca notifikasi GoPay, jadi kamu menekan **Konfirmasi lunas** di admin setelah uang masuk.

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
| `DISCORD_WEBHOOK_URL` | opsional (cadangan) — lebih mudah isi webhook di /admin → Pesanan |
| `SESSION_SECRET` | opsional, string acak panjang untuk cookie admin |
| `MAX_FILE_MB` | opsional, batas upload file (default 200) |

Setelah mengisi / menyambung storage → **Deployments → ⋯ → Redeploy**.

### 4. QRIS GoPay Merchant
- Di aplikasi GoPay Merchant ambil **QRIS statis** tokomu, baca QR-nya dengan pemindai QR, salin teksnya (diawali `000201`).
- Buka `/admin` → tab **Pesanan** → tempel di kotak "QRIS toko" → **Simpan**. Nama merchant yang terbaca tampil untuk dicek.
- Di kartu **Webhook Discord** (tab Pesanan) tempel URL webhook channel-mu → **Simpan** → **Kirim tes**. Tiap pesanan baru & pembayaran lunas masuk ke Discord (kode KAII-…, produk, nominal, username Discord, lisensi Roblox).

**Alur pembeli:** pilih produk → isi Discord → QRIS muncul dengan nominal `harga + kode unik (1–999)` → bayar → kamu dapat notifikasi uang masuk di GoPay Merchant → di admin → Pesanan klik **Konfirmasi lunas** → halaman pembeli otomatis berubah menjadi petunjuk **DM Discord**.

**Aset premium tidak diunduh dari web.** Pembeli wajib mengisi *username Roblox atau ID group* (lisensi) dan mendapat **kode pembelian** `KAII-XXXX-XXXX-XXXX`. Setelah lunas ia diarahkan bergabung ke server Discord dan DM username admin membawa kode itu; kamu kirim aset manual sesuai lisensi. Link server & username DM diatur di /admin → Profil & Link. Pembeli bisa cek status lewat menu **Riwayat** memakai kode pembelian (detail + petunjuk) atau username Discord (daftar saja, kode disamarkan).

**Diskon & voucher:** diskon per produk (persen / nominal, tanggal berakhir opsional) diatur di form produk; kode voucher di tab **Voucher** (batas pakai, minimal belanja, tanggal berakhir, produk tertentu). Harga dihitung ulang di server saat checkout; hasil akhir minimal Rp 1.000.

### 5. Pakai
Buka `https://DOMAIN-KAMU.vercel.app/admin` → login → isi produk, upload file, atur warna, profil, dan link.
Panel admin menampilkan peringatan kuning bila ada bagian yang belum tersambung.

## Cara kerja file
- File produk disimpan di Blob **private** (tidak punya URL publik). Produk gratis diunduh lewat tombol di toko; aset premium dikirim manual lewat DM Discord (file di Blob untuk premium bersifat opsional, sebagai arsipmu).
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
- `api/index.js` — seluruh endpoint API
- `lib/store.js` — akses Redis · `seed/products.json` — produk contoh pertama kali
