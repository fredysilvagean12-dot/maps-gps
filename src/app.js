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
const Cap = (typeof window !== 'undefined') ? window.Capacitor : null;
const isNative = !!(Cap && typeof Cap.isNativePlatform === 'function' && Cap.isNativePlatform());
// lectura PEREZOSA de plugins (Capacitor registra Capacitor.Plugins al arrancar el bridge)
const CapGeolocation = () => Cap?.Plugins?.Geolocation;
const CapHaptics = () => Cap?.Plugins?.Haptics;
const CapSplashScreen = () => Cap?.Plugins?.SplashScreen;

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
  // Capacitor Haptics (Android nativo)
  try { if (CapHaptics() && typeof CapHaptics().vibrate === 'function') CapHaptics().vibrate(); } catch (_e) { /* noop */ }
  try { if (CapHaptics() && typeof CapHaptics().impact === 'function') CapHaptics().impact({ style: 'HEAVY' }); } catch (_e) { /* noop */ }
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
  if (!myMarker) myMarker = L.marker([cur.lat, cur.lng], { icon: PIN_ICON() }).addTo(map);
  else myMarker.setLatLng([cur.lat, cur.lng]);

  if (!centered) { map.setView([cur.lat, cur.lng], 16); centered = true; }

  // en modo conductor, mi ubicación ES el vehículo rastreado
  if (role === 'conductor') {
    setVehicle(cur, /*fromSelf=*/true);
  }

  if (!destino) updateUI(); // refrescar aunque no haya destino
}

function onGeoErr(err) {
  console.warn('[geo]', err && err.message ? err.message : err);
}

/* GPS nativo con @capacitor/geolocation; fallback a navigator.geolocation. */
async function startGeo() {
  if (geoWatchId !== null) return;

  // ---- Capacitor (Android nativo) ----
  if (CapGeolocation()) {
    try { await CapGeolocation().requestPermissions(); } catch (_e) { /* noop */ }
    try {
      const id = await CapGeolocation().watchPosition(
        { enableHighAccuracy: true, timeout: 15000 },
        (pos, err) => { if (err) { onGeoErr(err); return; } if (pos) onMyPos(pos); }
      );
      geoWatchId = id || 'cap';
      return;
    } catch (e) {
      console.warn('Capacitor Geolocation watchPosition falló, uso web.', e);
    }
  }

  // ---- fallback web ----
  if (!('geolocation' in navigator)) { console.warn('Geolocation no soportada'); return; }
  geoWatchId = navigator.geolocation.watchPosition(onMyPos, onGeoErr, {
    enableHighAccuracy: true, maximumAge: 1000, timeout: 15000,
  });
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

  if (!vehicleMarker) vehicleMarker = L.marker([vehiclePos.lat, vehiclePos.lng], { icon: VEHICLE_ICON() }).addTo(map);
  else vehicleMarker.setLatLng([vehiclePos.lat, vehiclePos.lng]);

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

/* ------------------------------ Splash -----------------------------------*/
function hideSplash() {
  const s = $('splash');
  if (s) s.classList.add('hide');
  // ocultar splash NATIVA de Capacitor (@capacitor/splash-screen)
  try { if (CapSplashScreen() && typeof CapSplashScreen().hide === 'function') CapSplashScreen().hide(); } catch (_e) { /* noop */ }
}

/* ------------------------------- Init ------------------------------------*/
function init() {
  initMap();
  initBroadcast();
  startGeo();

  // botones
  $('modeConductor').addEventListener('click', () => setRole('conductor'));
  $('modeVivo').addEventListener('click', () => setRole('vivo'));
  $('btnSimular').addEventListener('click', simularAutoAcercandose);
  $('btnStopSim').addEventListener('click', stopSim);
  $('btnCenter').addEventListener('click', () => {
    const v = vehiclePos || myPos;
    if (v && map) map.setView([v.lat, v.lng], 16);
  });
  $('btnSetDest').addEventListener('click', () => {
    const base = myPos || map.getCenter();
    setDestino({ lat: base.lat, lng: base.lng });
  });
  $('btnWs').addEventListener('click', () => {
    const url = $('wsUrl').value.trim();
    if (url) connectWS(url);
  });

  // Firebase Realtime Database
  initFirebase();
  const btnFb = $('btnFirebase');
  if (btnFb) btnFb.addEventListener('click', firebaseConnect);

  // Paraderos + congestión + TTS
  initParaderosCongestion();

  setRole('conductor');
  updateUI();

  // ocultar splash al cargar (estilo Google)
  window.addEventListener('load', () => setTimeout(hideSplash, 800));
  setTimeout(hideSplash, 2500); // por si 'load' ya pasó

  // PWA service worker
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
    });
  }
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
  const tts = Cap?.Plugins?.TextToSpeech;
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
  for (const id of Object.keys(paraderoMarkers)) { try { map.removeLayer(paraderoMarkers[id]); } catch (_e) {} delete paraderoMarkers[id]; }
  for (const p of paraderos) {
    const m = L.marker([p.lat, p.lng], { icon: PARADERO_ICON() }).addTo(map).bindPopup(`Paradero: ${escapeHtml(p.name)}`);
    paraderoMarkers[p.id] = m;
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
      hablar(`Próximo paradero: ${p.name}`);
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
      if (now - congestionAnnouncedAt > 1500) { congestionAnnouncedAt = now; hablar('Congestión vehicular detectada en este tramo'); }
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
