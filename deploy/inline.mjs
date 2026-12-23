// Build the frontend, inline its JS/CSS into one HTML file, and substitute
// it into deploy/worker.js, writing the deployable Worker to /tmp.
// Usage: npm run build && node deploy/inline.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let html = fs.readFileSync(path.join(root, 'dist/index.html'), 'utf8');
html = html.replace(/<script[^>]*src="([^"]+)"[^>]*><\/script>/g, (_, src) =>
  '<script type="module">' + fs.readFileSync(path.join(root, 'dist', src), 'utf8').replace(/<\/script>/g, '<\\/script>') + '</' + 'script>');
html = html.replace(/<link[^>]*href="([^"]+\.css)"[^>]*>/g, (_, href) =>
  '<style>' + fs.readFileSync(path.join(root, 'dist', href), 'utf8') + '</style>');
const worker = fs.readFileSync(path.join(root, 'deploy/worker.js'), 'utf8')
  .replace('const HTML = __HTML_JSON__;', 'const HTML = ' + JSON.stringify(html) + ';');
const out = process.argv[2] || '/tmp/worker-bundle.js';
fs.writeFileSync(out, worker);
console.log(out, worker.length, 'bytes');
