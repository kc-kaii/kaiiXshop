// Server dev lokal (tanpa login Vercel):  npm run dev  →  http://localhost:3000
// Meniru Vercel: file statis dari /public, /api/* ke fungsi. Data disimpan di .devdata.json.
const http = require("http");
const fs = require("fs");
const path = require("path");
try { for (const l of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) { const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ""); } } catch {}
process.on("unhandledRejection", e => console.error("unhandledRejection:", e));
const handler = require("./api/[...path].js");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" };
http.createServer((req, res) => {
  let p = new URL(req.url, "http://x").pathname;
  if (p.startsWith("/api/")) return handler(req, res);
  if (p === "/") p = "/index.html"; else if (!path.extname(p)) p += ".html";
  const f = path.join(__dirname, "public", path.normalize(p).replace(/^(\.\.[\\/])+/, ""));
  if (f.startsWith(path.join(__dirname, "public")) && fs.existsSync(f)) { res.writeHead(200, { "Content-Type": MIME[path.extname(f)] || "application/octet-stream" }); return fs.createReadStream(f).pipe(res); }
  res.writeHead(404); res.end("Not found");
}).listen(process.env.PORT || 3000, () => console.log("Dev: http://localhost:" + (process.env.PORT || 3000)));
