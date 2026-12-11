#!/usr/bin/env node
// Trägt die Content Security Policy mit SHA-256-Hashes aller eingebetteten
// <script>- und <style>-Blöcke in public/index.html ein.
// Aufruf: node tools/csp.mjs          -> aktualisiert die Datei
//         node tools/csp.mjs --check  -> prüft nur (Exit-Code 1, wenn veraltet)
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const FILE = process.argv.find((a) => a.endsWith('.html')) || new URL('../public/index.html', import.meta.url);
const html = readFileSync(FILE, 'utf8');
const hash = (s) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;
const blocks = (tag) => [...html.matchAll(new RegExp(`<${tag}(?![^>]*\\ssrc=)[^>]*>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => hash(m[1]));

const policy = [
  "default-src 'none'",
  `script-src ${blocks('script').join(' ')} https://cdn.jsdelivr.net`,
  `style-src ${blocks('style').join(' ')}`,
  "img-src 'self' data: blob:",
  'connect-src https://*.supabase.co wss://*.supabase.co',
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');

const re = /(<meta http-equiv="Content-Security-Policy" content=")[^"]*(">)/;
if (!re.test(html)) { console.error('CSP-Meta-Tag nicht gefunden.'); process.exit(2); }
const out = html.replace(re, `$1${policy}$2`);
if (process.argv.includes('--check')) {
  if (out !== html) { console.error('CSP ist veraltet: node tools/csp.mjs ausführen.'); process.exit(1); }
  console.log('CSP ist aktuell.');
} else {
  writeFileSync(FILE, out);
  console.log(out === html ? 'CSP war schon aktuell.' : 'CSP aktualisiert.');
}
