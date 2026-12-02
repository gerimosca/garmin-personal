# garmin-personal

Hub personal y auto-hosteado de datos de Garmin Connect, sin suscripción.
Sincroniza actividades y bienestar (sueño, HRV, estrés, body battery, SpO2,
respiración) a una base SQLite local, calcula tu carga de entrenamiento
(CTL/ATL/TSB al estilo TrainingPeaks) y tendencias de recuperación, y expone
todo a Claude a través de un servidor MCP — incluyendo poder programar
entrenamientos para que se sincronicen al reloj.

Usa la API no oficial de Garmin Connect (la misma que usan la app y la web),
autenticándote con tu usuario/contraseña reales. No depende del partnership
de Garmin Health API ni de ningún servicio de terceros: todo corre en tu
máquina y los datos quedan en `data/garmin.db`.

## Setup

```bash
npm install
cp .env.example .env
# Editá .env con tu email/contraseña de Garmin Connect y tus HR_MAX/HR_REST reales
npm run login
```

`npm run login` hace el primer login y cachea la sesión en `data/tokens/`
(dura meses; se refresca sola). Después de esto casi nunca vuelve a pedir
usuario/contraseña.

> **Si tenés verificación en dos pasos (MFA) activada en tu cuenta Garmin**,
> esta librería no-oficial puede no soportarla bien en el primer login.
> Si falla, desactivá temporalmente el MFA, corré `npm run login` una vez
> (el token queda cacheado por mucho tiempo), y podés volver a activarlo.

## Uso básico

```bash
npm run sync                  # últimos 14 días de bienestar + hasta 500 actividades, recalcula CTL/ATL/TSB
npm run sync -- 60 500        # día/actividades explícitos
npm run status                 # muestra CTL/ATL/TSB actual y tendencias de sueño/HRV/estrés
npm run cli -- export-pages    # regenera docs/data/snapshot.json para el panel (local o GitHub Pages)
npm run cli -- backfill-location  # completa lat/lon/lugar en actividades ya sincronizadas, sin llamar a Garmin
npm test                       # pruebas: formato de entrenamientos, carga, cálculos del panel y datos publicados
```

## Panel web (GitHub Pages, se sincroniza solo)

`docs/index.html` es un panel con drill-down año → mes → día y comparación
de carreras por lugar (mismo punto de partida). Lee `docs/data/snapshot.json`
en tiempo de carga — no tiene nada embebido — así que un `git push` que
actualice ese JSON alcanza para refrescar el panel publicado, sin tocar el HTML.

Un workflow de GitHub Actions (`.github/workflows/sync.yml`) sincroniza con
Garmin **cada hora** (no al instante que termina la carrera — Garmin no
ofrece webhooks personales, así que esto es lo más cercano a automático sin
dejar una PC prendida 24/7) y empuja el snapshot actualizado al repo, lo que
redespliega Pages solo.

### Poner esto en GitHub

1. **Repo privado.** Importante: ⚠️ aunque el repo sea privado, GitHub Pages en
   cuentas gratuitas publica el sitio en una URL pública sin login
   (`tuusuario.github.io/repo`) — "no listada" pero no protegida. No
   compartas ese link. Si tu plan permite restringir la visibilidad de Pages
   (Settings → Pages), activalo.
2. **Secrets** (Settings → Secrets and variables → Actions → *Secrets*):
   `GARMIN_EMAIL`, `GARMIN_PASSWORD`.
3. **Variables** (misma pantalla, pestaña *Variables*, opcionales):
   `GARMIN_DOMAIN`, `HR_MAX`, `HR_REST`.
4. **Pages**: Settings → Pages → Source: *Deploy from a branch* → Branch:
   `main`, carpeta `/docs`.
5. Primera corrida manual: Actions → *Sync Garmin data* → *Run workflow*
   (no hace falta esperar la hora en punto).

### Cambiar la frecuencia

Editá el `cron` en `.github/workflows/sync.yml` (`0 * * * *` = cada hora en
punto). GitHub Actions no garantiza el minuto exacto bajo carga, y bajar de
~15 minutos no suma mucho dado que Garmin no actualiza más seguido que eso
de todos modos.

### Por qué la base local no se persiste entre corridas

El caché de GitHub Actions es inmutable por clave — no sirve para ir
acumulando una base de datos entre corridas (ver el comentario en
`sync.yml`). Por eso cada corrida arranca con una base vacía y vuelve a traer
el historial completo de Garmin: `getActivities` es **una sola llamada** sin
importar cuántas actividades pidas, así que subir el límite a 500 no pega
más fuerte a la API, solo evita perder historial viejo. Lo único que sí se
cachea entre corridas (con una clave rotativa) son los tokens de sesión, para
no tener que loguearse con usuario/contraseña cada hora.

### Preview local

Como el panel usa `fetch()`, abrir el HTML directo con doble-click no
funciona (el navegador bloquea `fetch` sobre `file://`). Usá un server
estático:

```bash
npx serve docs
```

## Conectar con Claude (MCP)

Este proyecto expone un servidor MCP (`src/mcp/server.ts`) con herramientas
para leer tus datos y para empujar entrenamientos al reloj. Registralo en
Claude Code así, desde esta carpeta:

```bash
claude mcp add garmin-personal -- npx tsx src/mcp/server.ts
```

(o el equivalente manual en `.mcp.json` / la config de Claude Desktop,
apuntando al mismo comando). Una vez registrado, en cualquier chat podés
pedirle a Claude cosas como:

- "Sincronizá mis datos de Garmin de los últimos 7 días"
- "¿Cómo viene mi CTL/ATL/TSB?"
- "¿Cómo vengo durmiendo esta semana comparado con el mes pasado?"
- "Programame una carrera de 8km para el jueves"

### Herramientas disponibles

| Herramienta | Qué hace |
|---|---|
| `sync_now` | Trae actividades + bienestar recientes de Garmin y recalcula CTL/ATL/TSB |
| `get_activities` | Lista actividades sincronizadas |
| `get_daily_wellness` | Sueño, HRV, FC reposo, estrés, body battery, SpO2, respiración por día |
| `get_training_load` / `get_training_load_history` | CTL (fitness) / ATL (fatiga) / TSB (forma) |
| `get_wellness_trends` | Compara el promedio reciente vs. una línea base, por métrica |
| `push_running_workout` | Crea y programa un entrenamiento de running por distancia |
| `list_workouts` / `list_scheduled_workouts` | Lista templates / lo programado en el calendario |
| `unschedule_workout` / `delete_workout` | Saca del calendario / borra el template |
| `inspect_workout` | Dumpea la estructura cruda de un workout (ver abajo) |

## Cómo se calcula la carga de entrenamiento

Para cada actividad se usa el `activityTrainingLoad` que Garmin ya calcula
(Firstbeat) cuando está disponible; si no, se estima un TRIMP (Banister) a
partir de la FC promedio, duración y tus `HR_MAX`/`HR_REST` del `.env`. Con
ese TSS diario se corre el PMC estándar:

```
CTL_t = CTL_{t-1} + (TSS_t - CTL_{t-1}) / 42
ATL_t = ATL_{t-1} + (TSS_t - ATL_{t-1}) / 7
TSB_t = CTL_{t-1} - ATL_{t-1}
```

## Entrenamientos estructurados (series, ritmos objetivo, etc.)

`push_running_workout` solo crea entrenamientos simples por distancia (una
meta de distancia, sin series). Garmin no documenta el formato de workouts
con series/zonas objetivo, y los IDs internos (`stepType`, `endCondition`,
`targetType`) no están confirmados acá. Para extenderlo:

1. Armá a mano un entrenamiento con series en la app o la web de Garmin Connect.
2. Pedile a Claude (o corré `npm run cli -- inspect-workout <workoutId>`) que
   lo inspeccione — vas a ver la estructura JSON exacta con los IDs reales.
3. Replicá ese patrón en `src/workouts/push.ts`.

## Notas

- Los endpoints no documentados (HRV, estrés, body battery, SpO2, programar
  workouts) están confirmados contra el proyecto open-source
  `python-garminconnect`, pero son no oficiales: Garmin puede cambiarlos sin
  aviso. Cada fila de `daily_wellness` guarda el payload crudo en `raw_json`
  para poder re-parsear si algún campo cambia de nombre.
- Usa el módulo `node:sqlite` nativo de Node (experimental, pero sin
  dependencias de compilación nativa como `better-sqlite3`).
- La base `data/garmin.db` queda en `.gitignore` — nunca se sube. Lo único
  que viaja al repo es `docs/data/snapshot.json`, el resumen ya procesado
  que lee el panel (sin credenciales, sin el `raw_json` crudo de Garmin).
