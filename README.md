# Maps GPS

App web/PWA (estilo **Uber**) de **rastreo familiar en tiempo real** sobre
**OpenStreetMap + Leaflet**, con **cálculo de distancia Haversine**, **ETA**,
**vibración nativa** cuando el vehículo está a **menos de 150 m**, modos
**"Familiar Conductor"** y **"Ver en Vivo"**, y botón **"Simular Auto
Acercándose"**.

- 🟦 **Color de marca:** blanco `#FFFFFF` + celeste `#00B4D8`.
- 📍 **Ícono:** cuadrado blanco con **pin estilo Google Maps celeste**.
- 💾 **PWA:** instalable, service worker, funciona como app; splash estilo Google.

---

## 1. Requisitos cubiertos

1. **Ícono cuadrado blanco `#FFFFFF` + pin de ubicación estilo Google Maps `#00B4D8`.**
   - `icons/icon.svg`, `icons/icon-192.png`, `icons/icon-512.png`,
     `icons/apple-touch-icon.png`, `icons/favicon-*.png`.
   - `manifest.webmanifest` (`background_color`/`theme_color`, `maskable`, etc.).
   - Generador sin dependencias: `python3 tools/generate_icons.py`
     (escribe PNG puro-Python; produce fondo blanco + pin celeste + punto blanco).

2. **Splash Screen estilo Google.**
   - `index.html` → `#splash`: fondo **blanco**, logo pin **celeste** centrado,
     texto **"Maps GPS"** en celeste; se oculta al cargar (`hideSplash`).
   - `manifest.webmanifest` → `background_color:#FFFFFF`, `theme_color:#00B4D8`
     (splash nativa al instalar la PWA).

3. **Rastreo familiar en tiempo real (estilo Uber).**
   - **Mapa interactivo** `L.map` + **OpenStreetMap** tiles + **Leaflet 1.9.4**.
   - **Distancia Haversine** (`haversineM`, R=6 371 000 m) entre vehículo y
     destino + `distM` + **recorrido total** + **ETA** (`distancia/velocidad`;
     usa `GeolocationCoordinates.speed`, estimación por Δd/Δt o ~30 km/h).
   - **Vibración nativa** `navigator.vibrate(1000)` cuando `dist < 150 m`
     (con `inside150` + cooldown; reutiliza `VIBRATE_M`).
   - **Modo "Familiar Conductor"**: lee `navigator.geolocation.watchPosition`
     (alta precisión), muestra tu pin y **retransmite** tu posición.
   - **Modo "Ver en Vivo"**: **recibe** la posición del conductor en vivo y
     actualiza el marcador 🚗, distancia, ETA, velocidad y vibración.
   - **Botón "Simular Auto Acercándose"**: crea un vehículo sintético a ~800 m
     y lo mueve hacia el destino (25 m/0.5 s) recalculando todo y vibrando a
     <150 m; **Detener simulación**.
   - **Sincronización real-time** con transporte intercambiable:
     `BroadcastChannel('maps-gps')` (pestañas del mismo navegador) + **WebSocket**
     opcional (`wss://…`) para **rastreo entre dispositivos**. Ver §4.
   - **Destino**: tocar el mapa o "Destino = mi ubicación"; línea de ruta celeste.

4. **Documentación:** este `README.md` (cómo se creó, arquitectura, **cómo
   compilar en GitHub**).

---

## 2. Estructura del proyecto

```
maps-gps/
├── index.html                 # shell + splash + contenedores + Leaflet CDN
├── manifest.webmanifest       # PWA: nombre "Maps GPS", iconos, colores
├── sw.js                      # service worker (cachea shell; passthrough OSM/CDN)
├── package.json               # scripts: build / serve / dev / icons + Capacitor
├── capacitor.config.json      # Capacitor: appId, appName "Maps GPS", webDir dist, splash
├── android/                   # app Android NATIVA (Capacitor 8, gradle) -> APK
│   ├── app/src/main/...       # AndroidManifest, res/mipmap-*, res/drawable/splash, MainActivity
│   └── gradlew  settings.gradle  capacitor.settings.gradle  variables.gradle
├── .github/workflows/
│   ├── pages.yml              # PWA -> GitHub Pages
│   └── build-apk.yml          # Android nativo -> app-debug.apk (GitHub Actions)
├── README.md
├── src/
│   ├── app.js                 # lógica: mapa, GPS, Haversine, ETA, vibración, modos, sim, sync
│   └── styles.css             # tema blanco + celeste
├── icons/
│   ├── icon.svg               # ícono fuente (pin celeste en cuadrado blanco)
│   ├── icon-192.png  icon-512.png  apple-touch-icon.png  favicon-16/32.png
├── tools/
│   ├── generate_icons.py      # generador PNG puro-Python (sin deps)
│   ├── build.mjs              # "compila" estático -> dist/ (Node, sin deps)
│   └── generate_android_assets.mjs  # iconos+splash Android (@napi-rs/canvas)
└── .github/workflows/pages.yml# CI: build + deploy a GitHub Pages
```

---

## 3. Cómo se creó el proyecto

Proyecto **estático, sin framework ni build-step obligatorio**, para máxima
portabilidad y despliegue gratis:

- **HTML** semántico + **CSS** propio.
- **JS nativo (ES Modules)**; no se usa React/Vue.
- **Leaflet 1.9.4** y **OSM** vía CDN (`unpkg`); no se empaqueta.
- **PWA**: `manifest.webmanifest` + `sw.js`.
- **Íconos**: vector **SVG** + **PNG** generados por `tools/generate_icons.py`
  con un escritor PNG puro-Python (`zlib`+`struct`), sin Pillow.
- **Build**: `tools/build.mjs` (Node, sin dependencias) copia assets a `dist/`.
- **CI**: GitHub Actions (`pages.yml`) construye y publica en **GitHub Pages**.

**Regenerar iconos**

```bash
python3 tools/generate_icons.py     # sin pip; produce icons/*.png
```

---

## 4. Arquitectura

```
┌──────────────────────────┐   watchPosition   ┌────────────┐
│  Familiar Conductor       │◄─────────────────│  Geolocation│
│  (publica 'position')     │                  │  (navegador)│
└───────┬──────────────┬───┘                   └────────────┘
        │ BroadcastChannel ('maps-gps')                
        │ + WebSocket (wss://… relay)                
        │ + Firebase Realtime Database (REST+SSE) ──┐
        ▼                                           ▼
┌──────────────────────────┐                ┌──────────────┐
│  Ver en Vivo              │  haversineM   │  Leaflet map │
│  (recibe 'position')      │──────────────►│  + OSM tiles │
│  dist <150m -> vibrate    │   ETA         └──────────────┘
└──────────────────────────┘
```

- **Mensaje de sync** (`{type:'position', origin, lat, lng, speed, accuracy, ts, role}`).
  `origin` evita eco propio. Mismo esquema por BroadcastChannel, WebSocket y Firebase.
- **Haversine** local, sin APIs de pago. **ETA** derivado. **Simulación** local.
- **Service worker**: cachea la shell; no cachea tiles OSM ni CDN cross-origin.
- **Sin backend obligatorio.** Sync local (BroadcastChannel) + opcional
  **WebSocket relay** o **Firebase Realtime Database (gratis)**. Para
  **rastreo familiar entre dos celulares distintos por internet**, usa
  **Firebase RTDB** (ver §6.3): campo para **pegar la URL de Firebase**,
  sala familiar y `auth` opcional; **sin SDK** (REST `PUT .json` + streaming
  SSE `Accept: text/event-stream`).

> Nota honesta: en web, `navigator.vibrate` requiere **contexto seguro
> (HTTPS)** y soporte; **iOS Safari no soporta vibración web**. En la **app
> nativa Android** la vibración usa **@capacitor/haptics** (nativa) +
> `navigator.vibrate` fallback. La **geolocalización** usa
> **@capacitor/geolocation** en nativo (con permisos) y `navigator.geolocation`
> en web; requiere permiso + HTTPS. Tiles OSM/CDN requieren **internet**.
> **Firebase**: proyecto gratuito + Realtime Database; reglas de prueba
> `{".read":true,".write":true}` son **inseguras**; no es para datos sensibles.

---

## 5. Cómo ejecutar en local

### Opción A — servir estático (sin build)
```bash
npx serve .            # o cualquier servidor estático
# abre http://localhost:3000  (usa HTTPS en producción para GPS/vibración)
```

### Opción B — con build
```bash
npm run build          # -> dist/
npm run serve          # npx serve dist
```

### Probar sin GPS / sin 2º dispositivo
1. Abre la app, concede permiso de ubicación.
2. Toca el mapa para fijar **destino** (o "Destino = mi ubicación").
3. **"Simular Auto Acercándose"** → vehículo sintético + vibración a <150 m.
4. Para ver sync: abre **2 pestañas**; una en *Familiar Conductor*, otra en
   *Ver en Vivo*; la 2ª sigue a la 1ª. (En 1 pestaña, la simulación también
   emite eventos.)

---

## 6. Cómo compilarlo en GitHub

### 6.1 Build local (CI idéntico)
```bash
npm run build        # node tools/build.mjs  ->  dist/
```
No hay `npm install` necesario (build sin dependencias). Opcionalmente
`npm ci` si añades dependencias.

### 6.2 Publicar en GitHub Pages (gratis)
1. **Sube el repo** a GitHub (rama `main` o `master`).
2. *Settings → Pages → Build and deployment → Source: **GitHub Actions**.*
3. El workflow `.github/workflows/pages.yml` corre automáticamente en cada
   push: `checkout → setup-node → npm run build → upload-pages-artifact →
   deploy-pages`. También `workflow_dispatch` manual.
4. Tu app queda en `https://<usuario>.github.io/<repo>/`.
   - **HTTPS** incluido por Pages → GPS + vibración + PWA funcionan.
   - Si el repo no es `<usuario>.github.io`, revisa `start_url`/`scope`
     (`./`) en `manifest.webmanifest` y los `href` relativos.
5. **Regenerar iconos en CI** (opcional): añade `python3 tools/generate_icons.py`
   antes de `npm run build`.

### 6.3 Compilar APK Android nativo (Capacitor) en GitHub Actions

Incluido. **Capacitor 8** + `@capacitor/android` + **@capacitor/haptics** +
**@capacitor/geolocation** + **@capacitor/splash-screen**.

- Carpeta **`android/`** ya generada (`npx cap add android`) + `capacitor.config.json`
  (`appId com.mapasgps.app`, `appName "Maps GPS"`, `webDir dist`, `androidScheme https`).
- **Android nativo** usa `@capacitor/geolocation` (permisos + GPS alta precisión)
  y **@capacitor/haptics** para **vibración nativa** (<150 m); fallbacks web.
- **Splash nativa**: `@capacitor/splash-screen`, tema `AppTheme.NoActionBarLaunch`
  (`Theme.SplashScreen`), `windowSplashScreenBackground #FFFFFF`, splash
  **`@drawable/splash`**: fondo **blanco**, **pin celeste `#00B4D8`** centrado y
  título **"Maps GPS"** celeste; `SplashScreen.hide()` tras cargar; + splash web.
- **Icono nativo**: `res/mipmap-*` + `mipmap-anydpi-v26` adaptive
  (`ic_launcher`/`ic_launcher_round`/`ic_launcher_foreground`, fondo blanco +
  pin celeste). Generador `node tools/generate_android_assets.mjs`
  (`@napi-rs/canvas`, sin servicios externos). También `python3 tools/generate_icons.py`.
- **Permisos** `AndroidManifest.xml`: `INTERNET`, `ACCESS_NETWORK_STATE`,
  `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`, `VIBRATE`.

**Workflow:** `.github/workflows/build-apk.yml`
(`ubuntu-latest` + `setup-node` + `setup-java` **JDK 17** + Android SDK;
`npm ci` → `npm run build` → `npx cap sync android` → `./gradlew assembleDebug`
→ **`actions/upload-artifact` `app-debug.apk`**
(`android/app/build/outputs/apk/debug/app-debug.apk`)). Se asume repo-raíz =
proyecto con `android/`. Activar Actions; descargar artefacto **app-debug**.

**Compilar en local** (requiere JDK 17 + Android SDK; **no disponible** en este
Termux, por eso se genera el APK en GitHub Actions):
```bash
npm run build && npx cap sync android
cd android && ./gradlew assembleDebug      # -> app/build/outputs/apk/debug/app-debug.apk
```

**Rastreo entre 2 celulares con Firebase Realtime Database (gratis):**
1. Consola Firebase → proyecto **Spark** → **Realtime Database** → crear.
2. Copiar URL `https://TU-PROYECTO-default-rtdb.firebaseio.com`.
3. Reglas (prueba, inseguro): `{ "rules": { ".read": true, ".write": true } }`.
4. En **ambos** celulares: "Sincronización…" → pegar URL → **misma sala** →
   **Conectar Firebase**. Cada teléfono escribe `rooms/<sala>/<id>.json` y
   escucha `rooms/<sala>.json` por streaming; se ven en vivo (+vibración <150m).
   `auth` opcional (`?auth=`). No usa SDK Firebase.

---

## 7. Licencia
MIT. OpenStreetMap © contributors (tiles ODbL). Leaflet BSD-2.
