// Di-bundle jadi public/blob-client.js saat build (npm run build).
// Dipakai halaman admin untuk upload langsung dari browser ke Vercel Blob (tanpa batas 4.5 MB fungsi).
export { upload } from "@vercel/blob/client";
