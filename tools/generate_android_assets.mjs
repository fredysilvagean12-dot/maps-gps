#!/usr/bin/env node
/**
 * generate_android_assets.mjs — Genera iconos Android + splash nativa con canvas.
 *   node tools/generate_android_assets.mjs
 *
 *  - App icon (cuadrado BLANCO + pin celeste #00B4D8 + punto blanco):
 *      res/mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}/ic_launcher{,_round}.png
 *  - Adaptive foreground (pin celeste sobre transparente, safe-zone):
 *      res/mipmap-{...}/ic_launcher_foreground.png
 *  - Splash nativa (BLANCO + pin celeste centrado + título "Maps GPS" celeste):
 *      res/drawable/splash.png, drawable-port-* / drawable-land-*
 */
import { createCanvas } from '@napi-rs/canvas';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CELESTE = '#00B4D8';
const BLANCO = '#FFFFFF';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RES = resolve(ROOT, 'android/app/src/main/res');

const MIPMAPS = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

function drawPin(ctx, cx, cy, r, color, inner = BLANCO) {
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  // cola triangular
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.6, cy + r * 0.35);
  ctx.lineTo(cx + r * 0.6, cy + r * 0.35);
  ctx.lineTo(cx, cy + r * 1.7);
  ctx.closePath();
  ctx.fill();
  // punto blanco interior
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.42, 0, Math.PI * 2);
  ctx.fillStyle = inner;
  ctx.fill();
  ctx.restore();
}

function iconSquare(size) {
  const c = createCanvas(size, size);
  const ctx = c.getContext('2d');
  ctx.fillStyle = BLANCO;
  ctx.fillRect(0, 0, size, size);
  drawPin(ctx, size / 2, size * 0.42, size * 0.26, CELESTE, BLANCO);
  return c;
}

function foreground(size) {
  const c = createCanvas(size, size);
  const ctx = c.getContext('2d');
  // transparente; pin dentro de la zona segura (~66%)
  drawPin(ctx, size / 2, size * 0.44, size * 0.20, CELESTE, BLANCO);
  return c;
}

function splash(width, height) {
  const c = createCanvas(width, height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = BLANCO;
  ctx.fillRect(0, 0, width, height);
  const r = Math.min(width, height) * 0.16;
  const pinCy = height * 0.45;
  drawPin(ctx, width / 2, pinCy, r, CELESTE, BLANCO);
  // título "Maps GPS" celeste, centrado bajo el pin
  ctx.fillStyle = CELESTE;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `bold ${Math.round(r * 0.9)}px sans-serif`;
  ctx.fillText('Maps GPS', width / 2, pinCy + r * 2.4);
  return c;
}

function save(canvas, path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, canvas.toBuffer('image/png'));
  console.log('->', path.replace(ROOT + '/', ''));
}

// --- app icons ---
for (const [dens, factor] of Object.entries(MIPMAPS)) {
  const base = Math.round(48 * factor);
  const dir = resolve(RES, `mipmap-${dens}`);
  save(iconSquare(base), resolve(dir, 'ic_launcher.png'));
  save(iconSquare(base), resolve(dir, 'ic_launcher_round.png'));
  const fg = Math.round(108 * factor);
  save(foreground(fg), resolve(dir, 'ic_launcher_foreground.png'));
}

// --- splash variants ---
save(splash(1080, 1920), resolve(RES, 'drawable/splash.png'));
for (const dens of Object.keys(MIPMAPS)) {
  // portrait
  save(splash(1080, 1920), resolve(RES, `drawable-port-${dens}/splash.png`));
  // landscape
  save(splash(1920, 1080), resolve(RES, `drawable-land-${dens}/splash.png`));
}

console.log('OK');
