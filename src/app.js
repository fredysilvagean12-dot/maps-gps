/* ============================================================================
 * Maps GPS — Rastreo familiar en tiempo real (estilo Uber)
 *   - Mapa interactivo OpenStreetMap + Leaflet
 *   - Distancia Haversine (m) + ETA
 *   - Vibración nativa cuando el vehículo está a < 150 m
 *   - Modo "Familiar Conductor" / Modo "Ver en Vivo"
 *   - Botón "Simular Auto Acercándose"
 *   - Sincronización en tiempo real: BroadcastChannel + WebSocket opcional
 * ==========================================================================*/

const CELESTE = '#00B4D8';
const VIBRATE_M = 150;            // umbral de vibración (metros)
const VIBRATE_MS = 1000;          // duración de vibración nativa
const DEFAULT_SPEED_MPS = 8.33;   // ~30 km/h si no hay velocidad medida
const CHANNEL_NAME = 'maps-gps';
const myId = 'id-' + Math.random().toString(36).slice(2) + Date.now().toString(36);

/* ------------------------------- Estado ----------------------------------*/
let map = null;
let myMarker = null;
let vehicleMarker = null;
let destinoMarker = null;
let routeLine = null;

let myPos = null;        // mi ubicación GPS {lat,lng,speed,accuracy,ts}
let vehiclePos = null;   // posición del vehículo rastreado {lat,lng,speed,ts}
let destino = null;      // {lat,lng}
let lastMyPos = null;
let totalDistM = 0;      // recorrido propio total (Haversine)
let speedMps = 0;        // velocidad actual del vehículo
let avgSpeedMps = 0;
let speedSamples = [];

let role = 'conductor';  // 'conductor' | 'vivo'
let geoWatchId = null;
let centered = false;

let chan = null;
let ws = null;
let simTimer = null;
let simRunning = false;

let vibrateCooldownT = 0;
let inside150 = false;

/* ------------------- Capacitor (nativo Android) --------------------------*/
const getCap = () => (typeof window !== 'undefined') ? window.Capacitor : null;
const Cap = getCap();
const isNative = !!(Cap && typeof Cap.isNativePlatform === 'function' && Cap.isNativePlatform());

/**
 * Devuelve el proxy del plugin Capacitor `name`, registrándolo si hace falta.
 * NO lanza nunca: si el plugin no existe o no está disponible, devuelve null.
 *
 * Nota: esta app NO usa bundler (sirve src/app.js como ESM estático), así que
 * no se puede `import { SplashScreen } from '@capacitor/splash-screen'`. Los
 * paquetes de plugins registran `Capacitor.Plugins.X` vía `registerPlugin(...)`
 * en su JS; como no los importamos, lo hacemos a mano aquí contra el global
 * `window.Capacitor`. Si un plugin falla, NUNCA debe bloquear la carga inicial.
 */
function capPlugin(name) {
  try {
    const C = getCap();
    if (!C) return null;
    if (C.Plugins && C.Plugins[name]) return C.Plugins[name];
    const available = typeof C.isPluginAvailable === 'function' ? C.isPluginAvailable(name) : false;
    if (!available) return null;
    if (typeof C.registerPlugin === 'function') return C.registerPlugin(name);
    return null;
  } catch (_e) { return null; }
}

// lectura PEREZOSA de plugins (Capacitor registra el proxy al pedirlo)
const CapGeolocation = () => capPlugin('Geolocation');
const CapHaptics = () => capPlugin('Haptics');
const CapSplashScreen = () => capPlugin('SplashScreen');
const CapTextToSpeech = () => capPlugin('TextToSpeech');

/* ------------------- Firebase Realtime Database (REST + SSE) -------------*/
const FIREBASE_KEY = 'maps-gps-firebase';
let firebase = { url: '', room: 'familia', auth: '', eventSource: null, roomData: {} };

/* ----------------------------- Haversine ---------------------------------*/
/** Distancia en METROS entre dos puntos {lat,lng}. Fórmula de Haversine. */
export function haversineM(a, b) {
  if (!a || !b) return Infinity;
  const R = 6371000.0;
  const toRad = (d) => d * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/* ------------------------------ Geo utils --------------------------------*/
/** Punto a `distM` metros de (lat,lng) con rumbo `bearingDeg`. */
function destinationPoint(lat, lng, distM, bearingDeg) {
  const R = 6371000.0;
  const brg = bearingDeg * Math.PI / 180;
  const d = distM / R;
  const lat1 = lat * Math.PI / 180;
  const lng1 = lng * Math.PI / 180;
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(brg));
  const lng2 = lng1 + Math.atan2(Math.sin(brg) * Math.sin(d) * Math.cos(lat1),
                                 Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return { lat: lat2 * 180 / Math.PI, lng: ((lng2 * 180 / Math.PI + 540) % 360) - 180 };
}

/** Avanza `from` hacia `to` `stepM` metros (interpolación lineal corta). */
function moveTowards(from, to, stepM) {
  const d = haversineM(from, to);
  if (d <= stepM || d === 0) return { lat: to.lat, lng: to.lng };
  const f = stepM / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

/* ------------------------------- Vibración -------------------------------*/
/** Vibración NATIVA: @capacitor/haptics en app nativa + navigator.vibrate fallback. */
function vibrar(ms = VIBRATE_MS) {
  // Capacitor Haptics (Android nativo) — un fallo del plugin nunca debe propagarse
  try {
    const h = CapHaptics();
    if (h && typeof h.vibrate === 'function') { const r = h.vibrate(); if (r && typeof r.catch === 'function') r.catch(() => {}); }
  } catch (_e) { /* noop */ }
  try {
    const h = CapHaptics();
    if (h && typeof h.impact === 'function') { const r = h.impact({ style: 'HEAVY' }); if (r && typeof r.catch === 'function') r.catch(() => {}); }
  } catch (_e) { /* noop */ }
  // fallback web
  try { if (navigator.vibrate) navigator.vibrate(ms); } catch (_e) { /* noop */ }
}

/* ------------------------------- UI utils --------------------------------*/
const $ = (id) => document.getElementById(id);

function fmtDist(m) {
  if (!isFinite(m)) return '—';
  if (m >= 1000) return (m / 1000).toFixed(2) + ' km';
  return Math.round(m) + ' m';
}
function fmtEta(min) {
  if (!isFinite(min) || min < 0) return '—';
  if (min < 1) return '<1 min';
  const total = Math.round(min);
  const h = Math.floor(total / 60), m = total % 60;
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}
function fmtSpeed(mps) {
  if (!isFinite(mps) || mps < 0.1) return '0 km/h';
  return (mps * 3.6).toFixed(0) + ' km/h';
}

function setAlert(on, text) {
  const el = $('alert');
  if (!el) return;
  if (text) $('alertText').textContent = text;
  el.hidden = !on;
}

/* ------------------------------- Marcadores ------------------------------*/
const PIN_ICON = () => L.divIcon({
  className: 'pin-icon',
  html: `<div style="width:26px;height:26px;border-radius:50% 50% 50% 0;background:${CELESTE};
         transform:rotate(-45deg);box-shadow:0 2px 6px rgba(0,0,0,.3);border:2px solid #fff;"></div>`,
  iconSize: [26, 26], iconAnchor: [13, 26],
});
const VEHICLE_ICON = () => L.divIcon({
  className: 'vehicle-icon',
  html: `<div style="font-size:26px;line-height:26px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.4));">🚗</div>`,
  iconSize: [26, 26], iconAnchor: [13, 13],
});
const DEST_ICON = () => L.divIcon({
  className: 'dest-icon',
  html: `<div style="width:18px;height:18px;border-radius:50%;background:#E11D48;border:3px solid #fff;
         box-shadow:0 2px 6px rgba(0,0,0,.4);"></div>`,
  iconSize: [18, 18], iconAnchor: [9, 9],
});

/* ------------------------------ Mapa -------------------------------------*/
function initMap() {
  // Si Leaflet (CDN) no cargó, NO lanzar: la app no debe quedar trabada en splash.
  if (typeof L === 'undefined' || !L || typeof L.map !== 'function') {
    console.warn('[map] Leaflet no disponible todavía');
    map = null; routeLine = null;
    return;
  }
  // Evitar re-inicializar dos veces.
  const el = $('map');
  if (el && el._leaflet_id) { try { map.remove(); } catch (_e) {} }
  map = L.map('map', { zoomControl: true }).setView([4.6097, -74.0817], 14);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);

  routeLine = L.polyline([], { color: CELESTE, weight: 4, opacity: 0.8 }).addTo(map);

  map.on('click', (e) => {
    if (addingParadero) { addParaderoFromClick(e.latlng); return; }
    setDestino(e.latlng);
  });
}

function setDestino(latlng) {
  destino = { lat: latlng.lat, lng: latlng.lng };
  if (!destinoMarker) destinoMarker = L.marker(latlng, { icon: DEST_ICON() }).addTo(map);
  else destinoMarker.setLatLng(latlng);
  updateUI();
}

function updateRoute() {
  if (!routeLine) return;
  const pts = [];
  const origin = vehiclePos || myPos;
  if (origin) pts.push([origin.lat, origin.lng]);
  if (destino) pts.push([destino.lat, destino.lng]);
  routeLine.setLatLngs(pts);
}

/* ------------------------------ UI update --------------------------------*/
function vehicleForStats() {
  return vehiclePos || (role === 'conductor' ? myPos : null);
}

function updateUI() {
  try { _updateUI(); } catch (e) { console.warn('[ui]', e); }
}
function _updateUI() {
  const v = vehicleForStats();
  let distM = Infinity;
  if (v && destino) distM = haversineM(v, destino);

  // distancia + ETA
  $('distM').textContent = fmtDist(distM);
  const v_for_eta = speedMps > 0.5 ? speedMps : avgSpeedMps;
  const etaMin = (isFinite(distM) && distM > 0)
    ? distM / (v_for_eta > 0.5 ? v_for_eta : DEFAULT_SPEED_MPS) / 60
    : (isFinite(distM) ? 0 : NaN);
  $('eta').textContent = fmtEta(etaMin);
  $('speed').textContent = fmtSpeed(speedMps);
  $('total').textContent = totalDistM.toFixed(1);

  // alerta < 150 m + vibración nativa
  const now = Date.now();
  const isInside = isFinite(distM) && distM < VIBRATE_M;
  if (isInside) {
    setAlert(true, `¡Vehículo a menos de ${VIBRATE_M} m! ${fmtDist(distM)} · ETA ${fmtEta(etaMin)}`);
    if (!inside150 && now - vibrateCooldownT > 1500) { vibrar(); vibrateCooldownT = now; }
  } else {
    setAlert(false);
  }
  inside150 = isInside;

  // ---- Paraderos (próximo paradero por voz a <150 m) + Congestión (Waze) ----
  checkParaderos();
  checkCongestion();

  updateRoute();
}

/* ------------------------------ GPS --------------------------------------*/
function onMyPos(pos) {
  try {
    _onMyPos(pos);
  } catch (e) { console.warn('[geo] onMyPos', e); }
}
function _onMyPos(pos) {
  if (!pos || !pos.coords) return;
  const c = pos.coords;
  const cur = { lat: c.latitude, lng: c.longitude, accuracy: c.accuracy,
                speed: (typeof c.speed === 'number' ? c.speed : null), ts: pos.timestamp || Date.now() };

  // recorrido total propio (Haversine, anti-jitter mínimo 1 m)
  if (lastMyPos) {
    const d = haversineM(lastMyPos, cur);
    if (d >= 1 && d < 500) totalDistM += d;
  }
  lastMyPos = cur;
  myPos = cur;

  // mi marcador
  if (typeof L !== 'undefined' && map) {
    if (!myMarker) myMarker = L.marker([cur.lat, cur.lng], { icon: PIN_ICON() }).addTo(map);
    else myMarker.setLatLng([cur.lat, cur.lng]);
    if (!centered) { map.setView([cur.lat, cur.lng], 16); centered = true; }
  }

  // en modo conductor, mi ubicación ES el vehículo rastreado
  if (role === 'conductor') {
    setVehicle(cur, /*fromSelf=*/true);
  }

  if (!destino) updateUI(); // refrescar aunque no haya destino
}

function onGeoErr(err) {
  console.warn('[geo]', err && err.message ? err.message : err);
}

/* GPS nativo con @capacitor/geolocation; fallback a navigator.geolocation.
 * Un fallo del plugin de Geolocation NO debe romper la carga ni la splash. */
async function startGeo() {
  if (geoWatchId !== null) return;

  // ---- Capacitor (Android nativo) ----
  const CapGeo = CapGeolocation();
  if (CapGeo) {
    try { await CapGeo.requestPermissions(); } catch (_e) { /* noop */ }
    try {
      const id = await CapGeo.watchPosition(
        { enableHighAccuracy: true, timeout: 15000 },
        (pos, err) => {
          try {
            if (err) { onGeoErr(err); return; }
            if (pos) onMyPos(pos);
          } catch (e) { console.warn('[geo] callback', e); }
        }
      );
      geoWatchId = id || 'cap';
      return;
    } catch (e) {
      console.warn('Capacitor Geolocation watchPosition falló, uso web.', e);
    }
  }

  // ---- fallback web ----
  try {
    if (!('geolocation' in navigator)) { console.warn('Geolocation no soportada'); return; }
    geoWatchId = navigator.geolocation.watchPosition(
      (p) => { try { onMyPos(p); } catch (e) { console.warn('[geo]', e); } },
      onGeoErr,
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 }
    );
  } catch (e) { console.warn('[geo] web fallback', e); }
}

/* ------------------------------ Vehículo ---------------------------------*/
function setVehicle(p, fromSelf = false) {
  const prev = vehiclePos;
  vehiclePos = { lat: p.lat, lng: p.lng, ts: p.ts || Date.now() };

  // velocidad: usar la medida; si no, estimar por Δdistancia/Δt
  let sp = (typeof p.speed === 'number' && isFinite(p.speed)) ? p.speed : null;
  if (sp === null && prev && vehiclePos.ts > prev.ts) {
    const d = haversineM(prev, vehiclePos);
    const dt = (vehiclePos.ts - prev.ts) / 1000;
    if (dt > 0) sp = d / dt;
  }
  if (sp !== null && isFinite(sp)) {
    speedMps = sp;
    speedSamples.push(sp); if (speedSamples.length > 10) speedSamples.shift();
    avgSpeedMps = speedSamples.reduce((a, b) => a + b, 0) / speedSamples.length;
  }

  if (typeof L !== 'undefined' && map) {
    if (!vehicleMarker) vehicleMarker = L.marker([vehiclePos.lat, vehiclePos.lng], { icon: VEHICLE_ICON() }).addTo(map);
    else vehicleMarker.setLatLng([vehiclePos.lat, vehiclePos.lng]);
  }

  updateUI();

  // en modo conductor retransmitimos nuestra posición
  if (fromSelf && role === 'conductor') {
    send({ type: 'position', origin: myId, lat: vehiclePos.lat, lng: vehiclePos.lng,
           speed: speedMps, accuracy: p.accuracy ?? null, ts: vehiclePos.ts, role });
  }
}

/* ------------------------- Sincronización real-time ----------------------*/
function send(msg) {
  try { if (chan) chan.postMessage(msg); } catch (_e) { /* noop */ }
  try { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); } catch (_e) { /* noop */ }
  // Firebase Realtime Database (REST) como transporte entre dispositivos
  if (msg && msg.type === 'position') { firebasePublish(msg); }
}

function handleIncoming(msg) {
  if (!msg || msg.origin === myId) return;
  if (msg.type === 'position') {
    // en modo "Ver en Vivo" seguimos al conductor familiar
    setVehicle({ lat: msg.lat, lng: msg.lng, speed: msg.speed, ts: msg.ts, accuracy: msg.accuracy }, false);
    if (!centered && map) { map.setView([msg.lat, msg.lng], 16); centered = true; }
  }
}

function initBroadcast() {
  try {
    if ('BroadcastChannel' in window) {
      chan = new BroadcastChannel(CHANNEL_NAME);
      chan.onmessage = (e) => handleIncoming(e.data);
    }
  } catch (_e) { chan = null; }
}

function connectWS(url) {
  try { if (ws) ws.close(); } catch (_e) { /* noop */ }
  try {
    ws = new WebSocket(url);
    ws.onmessage = (e) => { try { handleIncoming(JSON.parse(e.data)); } catch (_e) { /* noop */ } };
    ws.onopen = () => { $('btnWs').textContent = 'Conectado'; send({ type: 'hello', origin: myId, role }); };
    ws.onclose = () => { $('btnWs').textContent = 'Conectar'; };
    ws.onerror = () => { $('btnWs').textContent = 'Conectar'; };
  } catch (e) { console.warn('WS', e); }
}

/* ------------- Firebase Realtime Database (REST + SSE streaming) ---------*/
/* Rastreo entre DOS celulares distintos por internet. Sin SDK: usa la API
 * REST de Firebase RTDB (PUT .json) + streaming SSE (Accept:text/event-stream).
 * Requiere proyecto Firebase GRATUITO (Spark) con Realtime Database activada.
 * Reglas de prueba (inseguras): {"rules":{".read":true,".write":true}}.
 */
function firebaseBaseUrl() { return (firebase.url || '').trim().replace(/\/+$/, ''); }
function firebaseRoomPath() {
  const room = encodeURIComponent((firebase.room || 'familia').trim() || 'familia');
  return `${firebaseBaseUrl()}/rooms/${room}`;
}
function firebaseAuthQS() {
  const a = (firebase.auth || '').trim();
  return a ? `?auth=${encodeURIComponent(a)}` : '';
}
function firebaseConfigured() { return !!firebaseBaseUrl(); }

async function firebasePublish(msg) {
  if (!firebaseConfigured()) return;
  try {
    const payload = { lat: msg.lat, lng: msg.lng, speed: msg.speed ?? null,
                      accuracy: msg.accuracy ?? null, ts: msg.ts || Date.now(),
                      role: msg.role || role, name: null };
    const url = `${firebaseRoomPath()}/${encodeURIComponent(myId)}.json${firebaseAuthQS()}`;
    await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  } catch (e) { console.warn('[firebase] publish', e); }
}

function applyFbPath(root, path, data) {
  const parts = path.split('/').filter(Boolean);
  let node = root;
  for (let i = 0; i < parts.length - 1; i++) { node[parts[i]] = node[parts[i]] || {}; node = node[parts[i]]; }
  if (parts.length === 0) return data;
  if (data === null) delete node[parts[parts.length - 1]];
  else node[parts[parts.length - 1]] = data;
  return root;
}

function renderFirebaseRoom() {
  const room = firebase.roomData || {};
  for (const [id, p] of Object.entries(room)) {
    if (!p || id === myId) continue;
    if (typeof p.lat !== 'number' || typeof p.lng !== 'number') continue;
    handleIncoming({ type: 'position', origin: id, lat: p.lat, lng: p.lng,
                     speed: p.speed, accuracy: p.accuracy, ts: p.ts, role: p.role });
  }
}

function handleFirebaseEvent(type, payload) {
  if (!payload) return;
  const { path = '', data } = payload;
  if (type === 'put') {
    if (path === '/' || path === '') firebase.roomData = data || {};
    else firebase.roomData = applyFbPath(firebase.roomData || {}, path, data);
  } else if (type === 'patch') {
    const obj = data || {};
    if (!firebase.roomData) firebase.roomData = {};
    if (path === '/' || path === '') {
      // patch superficial sobre la raíz
      for (const [k, v] of Object.entries(obj)) {
        if (v === null) delete firebase.roomData[k];
        else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
          firebase.roomData[k] = { ...(firebase.roomData[k] || {}), ...v };
        } else firebase.roomData[k] = v;
      }
    } else {
      // patch sobre un nodo concreto (p.ej. /<myId> con campos parciales)
      const parts = path.split('/').filter(Boolean);
      let node = firebase.roomData;
      for (let i = 0; i < parts.length; i++) { node[parts[i]] = node[parts[i]] || {}; node = node[parts[i]]; }
      Object.assign(node, obj);
    }
  }
  renderFirebaseRoom();
}

function firebaseListen() {
  firebaseStop();
  if (!firebaseConfigured()) return;
  try {
    const url = `${firebaseRoomPath()}.json${firebaseAuthQS()}`;
    const es = new EventSource(url);   // EventSource envía Accept: text/event-stream
    es.addEventListener('put', (e) => { try { handleFirebaseEvent('put', JSON.parse(e.data)); } catch (_e) { /* noop */ } });
    es.addEventListener('patch', (e) => { try { handleFirebaseEvent('patch', JSON.parse(e.data)); } catch (_e) { /* noop */ } });
    es.addEventListener('cancel', () => setFbStatus('cancelado (revisa reglas/auth)'));
    es.addEventListener('auth_revoked', () => setFbStatus('auth revocado'));
    es.onerror = () => setFbStatus('reconectando…');
    es.onopen = () => setFbStatus('conectado (streaming)');
    firebase.eventSource = es;
    setFbStatus('conectado (streaming)');
  } catch (e) { console.warn('[firebase] listen', e); setFbStatus('error'); }
}

function firebaseStop() {
  try { if (firebase.eventSource) firebase.eventSource.close(); } catch (_e) { /* noop */ }
  firebase.eventSource = null;
}

function setFbStatus(t) { const el = $('fbStatus'); if (el) el.textContent = t; }

function firebaseConnect() {
  firebase.url = ($('firebaseUrl')?.value || '').trim();
  firebase.room = ($('firebaseRoom')?.value || 'familia').trim() || 'familia';
  firebase.auth = ($('firebaseAuth')?.value || '').trim();
  try { localStorage.setItem(FIREBASE_KEY, JSON.stringify({ url: firebase.url, room: firebase.room, auth: firebase.auth })); } catch (_e) { /* noop */ }
  if (!firebaseConfigured()) { setFbStatus('pega la URL de tu Firebase Realtime Database'); return; }
  firebaseListen();
  // publicar mi posición actual si la tengo
  if (myPos && role === 'conductor') {
    firebasePublish({ lat: myPos.lat, lng: myPos.lng, speed: speedMps, accuracy: myPos.accuracy, ts: Date.now(), role });
  }
}

function initFirebase() {
  try {
    const saved = JSON.parse(localStorage.getItem(FIREBASE_KEY) || '{}');
    firebase.url = saved.url || ''; firebase.room = saved.room || 'familia'; firebase.auth = saved.auth || '';
  } catch (_e) { /* noop */ }
  if ($('firebaseUrl')) $('firebaseUrl').value = firebase.url;
  if ($('firebaseRoom')) $('firebaseRoom').value = firebase.room;
  if ($('firebaseAuth')) $('firebaseAuth').value = firebase.auth;
  if (firebaseConfigured()) firebaseListen();
}

/* ------------------------- Simulación: Auto acercándose ------------------*/
function simularAutoAcercandose() {
  stopSim();
  // asegurar destino
  if (!destino) {
    const base = myPos || map.getCenter();
    setDestino({ lat: base.lat, lng: base.lng });
  }
  const target = { lat: destino.lat, lng: destino.lng };

  // colocar vehículo a ~800 m del destino con rumbo aleatorio
  const bearing = Math.random() * 360;
  let cur = destinationPoint(target.lat, target.lng, 800, bearing);
  speedMps = 12; // ~43 km/h
  speedSamples = [12]; avgSpeedMps = 12;

  const STEP_M = 25;
  const TICK_MS = 500;

  simRunning = true;
  $('btnSimular').hidden = true;
  $('btnStopSim').hidden = false;

  const tick = () => {
    if (!simRunning) return;
    cur = moveTowards(cur, target, STEP_M);
    setVehicle({ lat: cur.lat, lng: cur.lng, speed: speedMps, ts: Date.now() }, role === 'conductor');
    // retransmitir también en modo "Ver en Vivo" para demo entre pestañas
    send({ type: 'position', origin: myId, lat: cur.lat, lng: cur.lng, speed: speedMps, ts: Date.now(), role: 'sim' });

    const d = haversineM(cur, target);
    if (d <= 8) { stopSim(); }
  };

  tick();
  simTimer = setInterval(tick, TICK_MS);
}

function stopSim() {
  simRunning = false;
  if (simTimer) { clearInterval(simTimer); simTimer = null; }
  const s = $('btnSimular'), ss = $('btnStopSim');
  if (s) s.hidden = false;
  if (ss) ss.hidden = true;
}

/* -------------------------------- Modos ----------------------------------*/
function setRole(r) {
  role = r;
  $('modeConductor').classList.toggle('active', r === 'conductor');
  $('modeVivo').classList.toggle('active', r === 'vivo');
  $('modeConductor').setAttribute('aria-selected', r === 'conductor');
  $('modeVivo').setAttribute('aria-selected', r === 'vivo');
  $('roleBadge').textContent = r === 'conductor' ? 'Familiar Conductor' : 'Ver en Vivo';
  $('hint').innerHTML = r === 'conductor'
    ? 'Modo <b>Familiar Conductor</b>: tu GPS se comparte en tiempo real con tu familia. Toca el mapa para fijar el <b>destino</b>.'
    : 'Modo <b>Ver en Vivo</b>: sigues en vivo al <b>Familiar Conductor</b>. Vibra si el vehículo está a <b>&lt;150 m</b>.';
  updateUI();
}

/* ------------------------------ Splash -----------------------------------
 * GARANTÍA ANTI-FREEZE: la splash (in-app #splash + nativa de Capacitor) SIEMPRE
 * se oculta. No depende de que ningún plugin (SplashScreen, Geolocation, Haptics,
 * TextToSpeech, Leaflet...) ni ningún paso de `init` tenga éxito. Se agenda ANTES
 * de cualquier cosa que pueda lanzar, hay hard-timeout absoluto, reintentos del
 * nativo, y se dispara también en `load`, `error`, `unhandledrejection` y
 * `DOMContentLoaded`. `SplashScreen.hide()` nunca lanza y su promesa se atrapa.
 * -------------------------------------------------------------------------*/
let splashHidden = false;
let nativeSplashDone = false;
const SPLASH_HARD_TIMEOUT_MS = 2500;

function hideSplash() {
  // splash web in-app (#splash)
  if (!splashHidden) {
    splashHidden = true;
    try { const s = $('splash'); if (s) s.classList.add('hide'); } catch (_e) { /* noop */ }
  }
  hideNativeSplash();   // siempre se intenta, sin importar errores previos
}

/** Oculta la splash NATIVA de Capacitor (@capacitor/splash-screen). Nunca lanza. */
function hideNativeSplash() {
  const tryHide = () => {
    if (nativeSplashDone) return;
    try {
      const C = getCap();
      if (!C) return;                                   // web puro: nada nativo que ocultar
      const isNative = typeof C.isNativePlatform === 'function' ? C.isNativePlatform() : !!window.androidBridge;
      if (!isNative) { nativeSplashDone = true; return; }
      let sp = (C.Plugins && C.Plugins.SplashScreen) || null;
      if (!sp && typeof C.registerPlugin === 'function') {
        try { sp = C.registerPlugin('SplashScreen'); } catch (_e) { sp = null; }
      }
      let p = null, invoked = false;
      if (sp && typeof sp.hide === 'function') { p = sp.hide(); invoked = true; }
      else if (typeof C.nativePromise === 'function') { p = C.nativePromise('SplashScreen', 'hide', {}); invoked = true; }
      if (invoked) {
        nativeSplashDone = true;
        if (p && typeof p.then === 'function') p.then(() => {}, () => {});  // atrapar rechazo async
      }
    } catch (_e) { /* noop: nunca propagar */ }
  };
  tryHide();                                  // intento inmediato
  try { setTimeout(tryHide, 300); } catch (_e) {}   // reintento si el bridge aún no está listo
  try { setTimeout(tryHide, 1200); } catch (_e) {}  // reintento final
}

/** Agenda TODAS las vías de ocultar splash. Se llama PRIMERO en init(). */
function scheduleSplashHide() {
  // cualquier error / rechazo no controlado también destraba la splash
  try { window.addEventListener('error', () => hideSplash()); } catch (_e) {}
  try { window.addEventListener('unhandledrejection', () => hideSplash()); } catch (_e) {}
  // hard timeout ABSOLUTO: pase lo que pase, la splash no se queda trabada
  try { setTimeout(hideSplash, SPLASH_HARD_TIMEOUT_MS); } catch (_e) {}
  // al cargar (load) + cuanto antes
  try {
    if (document.readyState === 'complete') { setTimeout(hideSplash, 400); }
    else { window.addEventListener('load', () => { try { setTimeout(hideSplash, 400); } catch (_e) {} }, { once: true }); }
  } catch (_e) {}
}

/** Ejecuta `fn` sin que un fallo rompa el resto de la inicialización. */
function safe(label, fn) {
  try { return fn(); } catch (e) { console.warn('[init]', label, e); return undefined; }
}

/* ------------------------------- Init ------------------------------------*/
function init() {
  // 1) ANTI-FREEZE: agendar ocultar splash ANTES de cualquier paso que pueda fallar.
  safe('scheduleSplashHide', scheduleSplashHide);

  // 2) registrar plugins nativos sin importaciones (app sin bundler). Fallo => noop.
  safe('registerPlugins', () => {
    capPlugin('SplashScreen'); capPlugin('Geolocation'); capPlugin('Haptics'); capPlugin('TextToSpeech');
  });

  safe('initMap', initMap);
  safe('initBroadcast', initBroadcast);
  safe('startGeo', () => { const r = startGeo(); if (r && typeof r.catch === 'function') r.catch((e) => console.warn('[geo]', e)); });

  // botones (cada listener protegido; elemento ausente => noop)
  const on = (id, fn) => safe('listener:' + id, () => { const el = $(id); if (el) el.addEventListener('click', fn); });
  on('modeConductor', () => setRole('conductor'));
  on('modeVivo', () => setRole('vivo'));
  on('btnSimular', () => { try { simularAutoAcercandose(); } catch (e) { console.warn('[sim]', e); } });
  on('btnStopSim', () => { try { stopSim(); } catch (e) { console.warn('[sim]', e); } });
  on('btnCenter', () => { const v = vehiclePos || myPos; if (v && map) map.setView([v.lat, v.lng], 16); });
  on('btnSetDest', () => { const base = myPos || (map ? map.getCenter() : null); if (base) setDestino({ lat: base.lat, lng: base.lng }); });
  on('btnWs', () => { const el = $('wsUrl'); const url = ((el && el.value) || '').trim(); if (url) connectWS(url); });

  // Firebase Realtime Database
  safe('initFirebase', initFirebase);
  safe('firebaseBtn', () => { const b = $('btnFirebase'); if (b) b.addEventListener('click', firebaseConnect); });

  // Paraderos + congestión + TTS
  safe('initParaderosCongestion', initParaderosCongestion);

  safe('setRole', () => setRole('conductor'));
  safe('updateUI', updateUI);

  // PWA service worker
  safe('serviceWorker', () => {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        try { navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e)); } catch (e) { console.warn('SW', e); }
      });
    }
  });

  // (red de seguridad) intentar ocultar splash otra vez al terminar init
  try { hideSplash(); } catch (_e) {}
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();

/* ============================================================================
 * PARADEROS + CONGESTIÓN VEHICULAR (estilo Waze) + TEXTO A VOZ (nativo)
 * ==========================================================================*/

const PARADERO_RADIUS_M = 150;         // "Próximo paradero" a <150 m
const SPEED_CONGESTION_KMH = 8;        // congestión: <8 km/h
const CONGESTION_MIN_MS = 30000;       // sostenido >30 s
const PARADEROS_KEY = 'maps-gps-paraderos';

let paraderos = [];                    // [{id,name,lat,lng}]
let paraderoMarkers = {};              // id -> L.marker
let addingParadero = false;
let stopAnnounced = new Set();         // ids de paraderos ya anunciados (dentro)
let congestionSince = null;            // timestamp inicio de tramo lento
let congestionActive = false;
let congestionMarker = null;
let congestionAnnouncedAt = 0;

/* ------------------------------ TTS nativo -------------------------------*/
/** Voz: @capacitor-community/text-to-speech (nativo) + speechSynthesis fallback. */
async function hablar(texto) {
  // @capacitor-community/text-to-speech: un fallo del plugin NUNCA debe propagarse ni bloquear la app.
  const tts = CapTextToSpeech();
  try {
    if (tts && typeof tts.speak === 'function') {
      await tts.speak({ text: texto, lang: 'es-ES', rate: 1.0, pitch: 1.0, volume: 1.0, category: 'ambient' });
      return;
    }
  } catch (e) { console.warn('[tts] nativo', e); }
  try {
    if ('speechSynthesis' in window) {
      const u = new SpeechSynthesisUtterance(texto);
      u.lang = 'es-ES';
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
    }
  } catch (e) { console.warn('[tts] web', e); }
}

/* ------------------------------ Paraderos --------------------------------*/
function loadParaderos() {
  try { paraderos = JSON.parse(localStorage.getItem(PARADEROS_KEY) || '[]') || []; } catch (_e) { paraderos = []; }
  redrawParaderoMarkers(); renderParaderoList();
}
function saveParaderos() { try { localStorage.setItem(PARADEROS_KEY, JSON.stringify(paraderos)); } catch (_e) { /* noop */ } }

const PARADERO_ICON = () => L.divIcon({
  className: 'paradero-icon',
  html: `<div style="width:22px;height:22px;border-radius:6px;background:#00B4D8;color:#fff;border:2px solid #fff;
         box-shadow:0 2px 6px rgba(0,0,0,.4);font-size:13px;line-height:18px;text-align:center;">🚏</div>`,
  iconSize: [22, 22], iconAnchor: [11, 11],
});

function redrawParaderoMarkers() {
  for (const id of Object.keys(paraderoMarkers)) { try { if (map) map.removeLayer(paraderoMarkers[id]); } catch (_e) {} delete paraderoMarkers[id]; }
  if (typeof L === 'undefined' || !map) return;   // sin Leaflet/mapa no dibujamos paraderos (no lanzar)
  for (const p of paraderos) {
    try {
      const m = L.marker([p.lat, p.lng], { icon: PARADERO_ICON() }).addTo(map).bindPopup(`Paradero: ${escapeHtml(p.name)}`);
      paraderoMarkers[p.id] = m;
    } catch (_e) { /* noop */ }
  }
}

function renderParaderoList() {
  const ul = $('paraderoList'); if (!ul) return;
  ul.innerHTML = '';
  for (const p of paraderos) {
    const li = document.createElement('li');
    li.innerHTML = `<span>🚏 ${escapeHtml(p.name)} <small>${p.lat.toFixed(5)},${p.lng.toFixed(5)}</small></span>`;
    const b = document.createElement('button'); b.className = 'btn ghost mini'; b.textContent = 'Quitar';
    b.addEventListener('click', () => removeParadero(p.id));
    li.appendChild(b); ul.appendChild(li);
  }
  const count = $('paraderoCount'); if (count) count.textContent = String(paraderos.length);
}

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

function addParaderoAt(latlng, name) {
  const p = { id: 'par-' + Date.now().toString(36) + Math.random().toString(36).slice(2),
              name: (name || 'Paradero').trim() || 'Paradero', lat: latlng.lat, lng: latlng.lng };
  paraderos.push(p); saveParaderos(); redrawParaderoMarkers(); renderParaderoList(); updateUI();
}
function removeParadero(id) {
  paraderos = paraderos.filter(p => p.id !== id); saveParaderos();
  stopAnnounced.delete(id); redrawParaderoMarkers(); renderParaderoList(); updateUI();
}
function addParaderoFromClick(latlng) {
  // nombre desde el campo o preguntar
  let name = ($('paraderoName')?.value || '').trim();
  if (!name) { try { name = (window.prompt('Nombre del paradero', 'Paradero') || 'Paradero').trim(); } catch (_e) { name = 'Paradero'; } }
  addParaderoAt(latlng, name);
  if ($('paraderoName')) $('paraderoName').value = '';
  setAddingParadero(false);
}
function setAddingParadero(on) {
  addingParadero = !!on;
  const b = $('btnAddParadero');
  if (b) { b.classList.toggle('active', addingParadero); b.textContent = addingParadero ? 'Toca el mapa…' : 'Añadir Paradero'; }
  const hint = $('paraderoHint'); if (hint) hint.style.display = addingParadero ? 'block' : 'none';
}

/* ------------------------- Próximo paradero <150 m -----------------------*/
function checkParaderos() {
  const v = vehicleForStats(); if (!v) return;
  for (const p of paraderos) {
    const d = haversineM(v, p);
    const inside = d < PARADERO_RADIUS_M;
    if (inside && !stopAnnounced.has(p.id)) {
      stopAnnounced.add(p.id);
      Promise.resolve(hablar(`Próximo paradero: ${p.name}`)).catch(() => {});
    } else if (!inside) {
      stopAnnounced.delete(p.id);
    }
  }
}

function atAnyParadero() {
  const v = vehicleForStats(); if (!v) return false;
  return paraderos.some(p => haversineM(v, p) < PARADERO_RADIUS_M);
}

/* ----------------------- Congestión vehicular (Waze) ---------------------*/
const CONGESTION_ICON = () => L.divIcon({
  className: 'congestion-icon',
  html: `<div style="width:26px;height:26px;border-radius:50%;background:#E11D48;color:#fff;border:2px solid #fff;
         box-shadow:0 2px 8px rgba(225,29,72,.6);font-size:15px;line-height:22px;text-align:center;">🚧</div>`,
  iconSize: [26, 26], iconAnchor: [13, 13],
});

function checkCongestion() {
  const v = vehicleForStats();
  const kmh = speedMps * 3.6;
  const atParadero = atAnyParadero();
  const slow = !!v && kmh < SPEED_CONGESTION_KMH && !atParadero;   // <8 km/h fuera de paradero
  const now = Date.now();

  if (slow) {
    if (congestionSince === null) congestionSince = now;
    if (!congestionActive && (now - congestionSince) >= CONGESTION_MIN_MS) {
      congestionActive = true;
      markCongestion(v);
      if (now - congestionAnnouncedAt > 1500) { congestionAnnouncedAt = now; Promise.resolve(hablar('Congestión vehicular detectada en este tramo')).catch(() => {}); }
    }
  } else {
    congestionSince = null;
    if (congestionActive) clearCongestion();
    congestionActive = false;
  }
}

function markCongestion(v) {
  try {
    if (!congestionMarker) congestionMarker = L.marker([v.lat, v.lng], { icon: CONGESTION_ICON() }).addTo(map);
    else congestionMarker.setLatLng([v.lat, v.lng]);
    congestionMarker.bindPopup('<b style="color:#E11D48">Congestión vehicular en este tramo</b>').openPopup();
  } catch (_e) { /* noop */ }
  setCongestionBanner(true);
}
function clearCongestion() {
  try { if (congestionMarker) { map.removeLayer(congestionMarker); congestionMarker = null; } } catch (_e) {}
  setCongestionBanner(false);
}
function setCongestionBanner(on) {
  const el = $('congestionBanner'); if (el) el.hidden = !on;
}

/* ------------------------------ Init extra -------------------------------*/
function initParaderosCongestion() {
  loadParaderos();
  const b = $('btnAddParadero'); if (b) b.addEventListener('click', () => setAddingParadero(!addingParadero));
}
