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
npm run cli -- enrich 8        # detalle por carrera y por sesión de bici (recorrido GPS, series, parciales, zonas) → docs/data/details/
npm run cli -- weather 40      # clima de Garmin al empezar cada carrera → docs/data/weather.json
npm run cli -- gear            # zapatillas registradas en Garmin Connect → docs/data/gear.json
npm run cli -- export-pages    # regenera snapshot.json y wellness.json para el panel
npm run cli -- push-workout "Suave 5 km" 5000 2026-12-05   # agenda un entrenamiento (lo usa el botón del panel)
# Bici estática: WK_SPORT=cycling y pasos por tiempo (WK_STEPS), sin distancia ni ritmo; así la manda el panel.
npm run cli -- backfill-location  # completa lat/lon/lugar en actividades ya sincronizadas, sin llamar a Garmin
npm test                       # pruebas: entrenamientos, carga, puntaje del día, cálculos del panel y datos publicados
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

1. **Visibilidad.** ⚠️ Este repo hoy es **público**, y GitHub Pages publica
   el panel en una URL sin login (`tuusuario.github.io/repo`). Todo lo que
   está en `docs/data/` (recorridos GPS, sueño, variabilidad, pulso) es
   visible para cualquiera, y queda en el historial de git. Con un repo
   privado, Pages en cuentas gratuitas sigue siendo una URL pública "no
   listada"; restringirla requiere un plan pago (Settings → Pages).
2. **Secrets** (Settings → Secrets and variables → Actions → *Secrets*):
   `GARMIN_EMAIL`, `GARMIN_PASSWORD`.
3. **Variables** (misma pantalla, pestaña *Variables*, opcionales):
   `GARMIN_DOMAIN`, `HR_MAX`, `HR_REST`.
4. **Pages**: Settings → Pages → Source: *Deploy from a branch* → Branch:
   `master`, carpeta `/docs`.
5. Primera corrida manual: Actions → *Sync Garmin data* → *Run workflow*
   (no hace falta esperar la hora en punto).
6. **Botones del panel** ("Sincronizar ahora", "Enviar al reloj", "Armar otro
   entrenamiento"): lanzan los workflows `sync.yml` y `push-workout.yml` con
   un token *fine-grained* de GitHub, solo para este repo, con permiso
   **Actions: Read and write**. Se pega una vez en el panel y queda guardado
   solo en ese navegador.
7. **Disparo externo (opcional).** GitHub a veces atrasa o saltea el cron en
   repos chicos, así que un servicio externo (cron-job.org) también lanza
   `sync.yml` cada hora con `scheduled=true` (se comporta como el cron: solo
   commitea si algo cambió). Usa otro token con el mismo permiso.

### Cambiar la frecuencia

Editá el `cron` en `.github/workflows/sync.yml` (`17 * * * *` = cada hora,
a los 17 minutos: la hora en punto es el horario más congestionado de GitHub). GitHub Actions no garantiza el minuto exacto bajo carga, y bajar de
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

Cada carrera tiene una carga en la escala estándar (una hora a tu umbral = 100):

1. **Con pulso**: TRIMP de Banister a partir del pulso promedio y la duración,
   con el pulso máximo, de reposo y de umbral que Garmin usa para tus zonas
   (`HR_MAX`/`HR_REST` del `.env` son solo el respaldo). Se prefiere al
   `activityTrainingLoad` de Garmin, que en el Forerunner 265 da el doble para
   el mismo esfuerzo y mezclaría escalas entre relojes.
2. **Sin pulso** (relojes viejos): minutos × tu carga por minuto habitual ×
   (tu ritmo de referencia / ese ritmo)², entre 0,6 y 1,6.

Solo cuentan las carreras de 2 minutos o más. Con la carga diaria se corre el
modelo estándar, igual en el panel (`pmcSeries` en `docs/lib/calc.js`) y en
el servidor para Claude (`src/analytics/trainingLoad.ts`); un test verifica
que den lo mismo:

```
CTL_t = CTL_{t-1} + (TSS_t - CTL_{t-1}) / 42      estado físico
ATL_t = ATL_{t-1} + (TSS_t - ATL_{t-1}) / 7       fatiga
TSB_t = CTL_{t-1} - ATL_{t-1}                     forma: cómo llegás al día
```

## Entrenamientos estructurados (series, ritmos objetivo, etc.)

Los entrenamientos pueden ir paso a paso: calentamiento, bloques con un rango
de ritmo (el reloj avisa si te salís), repeticiones, recuperaciones y vuelta a
la calma. El formato de Garmin está confirmado y documentado en
`src/workouts/structured.ts`; los objetivos son siempre por ritmo.

- **Desde el panel**: cada sesión del plan tiene "Enviar al reloj", y
  "Armar otro entrenamiento" deja elegir carrera, pasadas, ritmo sostenido,
  progresivo, fartlek o cuestas (`buildCustomWorkout` en `docs/lib/calc.js`).
- **Desde Claude**: `push_running_workout` acepta `steps` (JSON).

Todo pasa por la misma validación (`src/workouts/request.ts`) y se agenda una
sola vez: el mismo nombre el mismo día no se duplica, si el calendario de
Garmin no responde no se envía a ciegas, y si agendar falla se borra el
entrenamiento recién creado. Para ver la estructura cruda de uno armado a
mano: `npm run cli -- inspect-workout <workoutId>`.

## Notas

- Los endpoints no documentados (HRV, estrés, body battery, SpO2, programar
  workouts) están confirmados contra el proyecto open-source
  `python-garminconnect`, pero son no oficiales: Garmin puede cambiarlos sin
  aviso. Cada fila de `daily_wellness` guarda el payload crudo en `raw_json`
  para poder re-parsear si algún campo cambia de nombre.
- Usa el módulo `node:sqlite` nativo de Node (experimental, pero sin
  dependencias de compilación nativa como `better-sqlite3`).
- La base `data/garmin.db` queda en `.gitignore` — nunca se sube. Al repo
  (y por lo tanto a Pages) viaja `docs/data/`: `snapshot.json` (actividades,
  bienestar de hoy, calendario de Garmin), `wellness.json` (cada noche y día
  terminado: el único historial de bienestar), `details/` (recorrido GPS y
  series de cada carrera), `weather.json` y `gear.json`. Sin credenciales
  ni el `raw_json` crudo de Garmin.
- El bot commitea a `master` cada hora: antes de trabajar en local, `git pull
  --rebase`, y no commitees `docs/data/` generado en tu máquina.
