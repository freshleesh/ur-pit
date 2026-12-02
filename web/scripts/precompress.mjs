import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, '../dist');
const COMPRESS_EXTS = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest']);

let rawTotal = 0;
let gzTotal = 0;
let files = 0;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name);
      if (!COMPRESS_EXTS.has(ext)) continue;
      const raw = fs.readFileSync(full);
      const gz = zlib.gzipSync(raw, { level: 9 });
      if (gz.byteLength < raw.byteLength) {
        fs.writeFileSync(`${full}.gz`, gz);
        rawTotal += raw.byteLength;
        gzTotal += gz.byteLength;
        files++;
      }
    }
  }
}

if (fs.existsSync(distDir)) {
  walk(distDir);
  console.log(
    `[precompress] ${files} assets -> ${(gzTotal / 1024).toFixed(1)} KB gzipped (from ${(rawTotal / 1024).toFixed(1)} KB raw)`,
  );
}
