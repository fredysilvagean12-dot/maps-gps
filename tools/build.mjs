#!/usr/bin/env node
/**
 * build.mjs — "compila" la app estática/PWA a ./dist (sin dependencias).
 *   node tools/build.mjs
 */
import { mkdirSync, cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = resolve(ROOT, 'dist');

const ITEMS = ['index.html', 'manifest.webmanifest', 'sw.js', 'src', 'icons'];

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

for (const item of ITEMS) {
  cpSync(resolve(ROOT, item), resolve(DIST, item), { recursive: true });
}

console.log('build ->', DIST);
