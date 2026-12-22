/* ==========================================================================
   ST Vault — Local Preview & Distribution Server (Port 8090)
   Serves /web, /downloads/*.apk & *.zip, and /api/stash-export for real HTTP
   attachment downloads on mobile browsers where blob: downloads are blocked.
   ========================================================================== */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, 'web');
const DIST_DIR = path.join(__dirname, 'dist');
const PORT = Number(process.env.PORT || 8090);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive',
  '.zip': 'application/zip',
  '.svg': 'image/svg+xml',
};

// Ring buffer for mobile-friendly real HTTP attachment exports
const stashedExports = new Map();

function saveStashItem({ filename, content, mimeType }) {
  const id = crypto.randomBytes(8).toString('hex');
  stashedExports.set(id, {
    filename: filename || 'st-vault-backup.json',
    buffer: Buffer.from(content || '', 'utf-8'),
    mimeType: mimeType || 'application/octet-stream',
    createdAt: Date.now(),
  });
  // Keep at most 16 items in memory
  if (stashedExports.size > 16) {
    const oldestKey = stashedExports.keys().next().value;
    stashedExports.delete(oldestKey);
  }
  return id;
}

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(urlObj.pathname);

  // Stash dynamic client export so mobile browsers can download via real HTTP attachment URL
  if (req.method === 'POST' && pathname === '/api/stash-export') {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        const id = saveStashItem(body);
        const safeName = encodeURIComponent(body.filename || 'st-vault-backup.json');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, url: `/downloads/stashed/${id}/${safeName}` }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  // Serve stashed dynamic export
  if (pathname.startsWith('/downloads/stashed/')) {
    const parts = pathname.split('/');
    const id = parts[3];
    const item = stashedExports.get(id);
    if (!item) {
      res.writeHead(404);
      res.end('Export expired or not found');
      return;
    }
    const asciiFallback = item.filename.replace(/[^\x20-\x7E]/g, '_');
    const encodedUtf8 = encodeURIComponent(item.filename);
    res.writeHead(200, {
      'Content-Type': item.mimeType,
      'Content-Length': item.buffer.length,
      'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`,
      'Cache-Control': 'no-store',
    });
    res.end(item.buffer);
    return;
  }

  // Serve static compiled APK & ST Extension ZIP
  if (pathname.startsWith('/downloads/')) {
    const fileName = path.basename(pathname);
    const filePath = path.join(DIST_DIR, fileName);
    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const stat = fs.statSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  let relPath = pathname === '/' ? '/index.html' : pathname;
  const safePath = path.normalize(path.join(WEB_DIR, relPath));
  if (!safePath.startsWith(WEB_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  const ext = path.extname(safePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(safePath).pipe(res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`ST Vault preview server listening on http://localhost:${PORT}`);
});
