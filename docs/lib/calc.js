// Pure calculation helpers shared by the dashboard (docs/index.html) and the
// tests (test/panel.test.ts). No DOM, no page state: everything they need
// comes in as arguments, so they can run in Node as well as in the browser.
// Loaded as a classic script, so each function is a global for the page.

// The watch stopped measuring for a long stretch of the night (more than 30
// minutes without heart rate while asleep; decided by the sync, see
// sleepHasGaps in syncWellness.ts). Today's row carries sleep_incomplete,
// history and archive rows carry incomplete. A poor night with real data
// (no REM, low variability) is NOT incomplete: it counts.
function isIncompleteNight(w) {
  return !!w && (w.incomplete === true || w.sleep_incomplete === 1);
}

// Weather (Garmin's own record at the start of the run; see syncWeather.ts).
// Heat cost: the classic temperature + dew point rule (both °F) — under ~100
// it's free, above that pace slows progressively. Returns % slower (0 = none).
function heatCost(w) {
  if (!w || w.tempC == null || w.dewC == null) return 0;
  const sum = (w.tempC * 9) / 5 + 32 + (w.dewC * 9) / 5 + 32;
  const P = [[100, 0], [110, 0.75], [120, 1.5], [130, 2.5], [140, 3.75], [150, 5.25], [160, 7], [170, 9], [180, 11]];
  if (sum <= P[0][0]) return 0;
  for (let i = 1; i < P.length; i++) if (sum <= P[i][0]) return P[i - 1][1] + ((sum - P[i - 1][0]) / 10) * (P[i][1] - P[i - 1][1]);
  return 12;
}

function weatherText(w, long = false) {
  if (!w || w.tempC == null) return null;
  const n = (x) => String(Math.round(x));
  const parts = [`${n(w.tempC)} °C`];
  if (w.feelsC != null && Math.abs(w.feelsC - w.tempC) >= 2) parts.push(`sensación ${n(w.feelsC)} °C`);
  if (w.humidity != null) parts.push(`${w.humidity}% humedad`);
  if (w.windKmh != null && (long || w.windKmh >= 15)) parts.push(`viento ${w.windKmh} km/h`);
  if (w.desc) parts.push(w.desc.toLowerCase());
  return parts.join(" · ") + (long && w.station ? ` (estación ${w.station})` : "");
}

// Planned vs done: did this run do what the session asked? Distance, pace
// against the steps' ranges, and — with splits — the start and the build-up.
// Returns { tone: good|improve|watch, short, text }.
function planCheck(ses, a, detail) {
  const sec = (d) => `${Math.round(Math.abs(d) * 60)} s/km`;
  const pc = (p) => { let mm = Math.floor(p), ss = Math.round((p - mm) * 60); if (ss === 60) { mm++; ss = 0; } return `${mm}:${String(ss).padStart(2, "0")}`; };
  const notes = [];
  let tone = "good";
  const worse = (t) => { if (t === "watch" || tone === "good") tone = t; };
  const ratio = a.distanceKm / ses.km;
  const km = String(Math.round(a.distanceKm * 10) / 10).replace(".", ",");
  if (ratio < 0.85) { notes.push(`hiciste ${km} de ${String(ses.km).replace(".", ",")} km`); worse("improve"); }
  else if (ratio > 1.25) { notes.push(`hiciste ${km} km, más de lo previsto (${String(ses.km).replace(".", ",")})`); if (ratio > 1.5) worse("improve"); }
  else notes.push(`distancia ✓ (${km} km)`);

  const splits = (detail?.splits || []).filter((x) => x.paceMinPerKm > 2.5 && x.paceMinPerKm < 15 && x.distanceM >= 400);
  const runSteps = (ses.steps || []).flatMap((x) => (x.kind === "repeat" ? x.steps : [x])).filter((x) => x.kind === "run" && x.pace);
  const easy = ses.key !== "qual" || ses.kind === "Suave";
  if (easy && runSteps.length) {
    const r = runSteps[0].pace, p = a.paceMinPerKm;
    if (p < r.fast - 0.17) { notes.push(`ritmo ${pc(p)}: ${sec(r.fast - p)} más rápido que el tope de suave (${pc(r.fast)}). Los días suaves tienen que ser suaves`); worse("watch"); }
    else if (p < r.fast) notes.push(`ritmo ${pc(p)}, apenas por encima del tope de suave (${pc(r.fast)}): bien`);
    else if (p > r.slow) notes.push(`ritmo ${pc(p)}, más lento que el rango: está bien si te costó`);
    else notes.push(`ritmo ${pc(p)} dentro de lo pedido (${pc(r.slow)}–${pc(r.fast)}) ✓`);
    if (splits.length >= 2 && splits[0].paceMinPerKm < r.fast - 0.17 && p >= r.fast - 0.17)
      { notes.push(`arrancaste ${sec(r.fast - splits[0].paceMinPerKm)} más rápido de lo pedido en el primer tramo`); worse("improve"); }
  } else if (ses.kind === "Progresivo") {
    if (splits.length >= 3) {
      const n = Math.max(1, Math.round(splits.length / 3));
      const avg = (l) => l.reduce((t, x) => t + x.paceMinPerKm * x.distanceM, 0) / l.reduce((t, x) => t + x.distanceM, 0);
      const d = avg(splits.slice(0, -n)) - avg(splits.slice(-n));
      if (d >= 0.1) notes.push(`el último tercio fue ${sec(d)} más rápido ✓`);
      else { notes.push(d > 0 ? `el cierre fue apenas ${sec(d)} más rápido: animate a subir más` : `el final no fue más rápido que el comienzo`); worse("improve"); }
    } else notes.push("cuando bajen los parciales vas a ver si el final fue más rápido");
  } else {
    notes.push(`${ses.kind.toLowerCase()}: los tramos rápidos no se ven en los parciales por km; fijate en el reloj si cumpliste las repeticiones`);
  }
  const text = notes[0].charAt(0).toUpperCase() + notes.join(" · ").slice(1) + ".";
  return { tone, short: tone === "good" ? "Cumplido" : tone === "watch" ? "Más fuerte de lo pedido" : "A medias", text };
}

function planCheckHtml(c, actId) {
  return `<p class="plan-check ${c.tone}" data-act="${actId}"><b>${c.short}:</b> ${c.text}</p>`;
}

// Human summary of a step list, e.g. "10' calentamiento · 6 × (1' a 5:15–4:55 + 2' trote) · final con LAP".
function stepsText(steps) {
  if (!steps || !steps.length) return "";
  const p = (m) => { const mm = Math.floor(m), ss = Math.round((m - mm) * 60); return ss === 60 ? `${mm + 1}:00` : `${mm}:${String(ss).padStart(2, "0")}`; };
  const dur = (e) => e.type === "time" ? (e.s % 60 ? `${e.s}"` : `${e.s / 60}'`) : e.type === "distance" ? `${String(Math.round(e.m / 100) / 10).replace(".", ",")} km` : "hasta LAP";
  const one = (x) => {
    const base = x.kind === "warmup" ? `${dur(x.end)} calentamiento` : x.kind === "cooldown" ? (x.end.type === "lap" ? "vuelta a la calma (LAP)" : `${dur(x.end)} vuelta a la calma`)
      : x.kind === "recovery" ? `${dur(x.end)} trote` : dur(x.end);
    return x.pace ? `${base} a ${p(x.pace.slow)}–${p(x.pace.fast)}` : base;
  };
  return "Guiado: " + steps.map((x) => x.kind === "repeat" ? `${x.times} × (${x.steps.map(one).join(" + ")})` : one(x)).join(" · ");
}

// When the distance is edited, scale a plain distance-only structure to match.
function rescaleSteps(steps, km) {
  if (!steps || !steps.every((x) => x.kind !== "repeat" && x.end.type === "distance")) return steps;
  const total = steps.reduce((t, x) => t + x.end.m, 0);
  return steps.map((x) => ({ ...x, end: { type: "distance", m: Math.max(100, Math.round((x.end.m / total) * km * 1000)) } }));
}
