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

// ---------- Time formatting: the one place minutes and seconds are rounded ----------
// Rounding the seconds can give 60 ("5:60"): it always carries to the minute.

// 5.5 minutes per kilometre → "5:30"
function paceText(m) {
  if (m == null || !Number.isFinite(m)) return "—";
  let mm = Math.floor(m), ss = Math.round((m - mm) * 60);
  if (ss === 60) { mm++; ss = 0; }
  return `${mm}:${String(ss).padStart(2, "0")}`;
}

// Minutes → "25:30", or "1:52:07" from an hour up.
function clockText(min) {
  if (min == null || !Number.isFinite(min)) return "—";
  const total = Math.round(min * 60);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

// Seconds → "7h 05m" (sleep and other long durations).
function hoursMinutesText(sec) {
  if (sec == null || !Number.isFinite(sec)) return "—";
  const total = Math.round(sec / 60);
  return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, "0")}m`;
}

// ---------- Training load (fitness / fatigue / form) ----------
// TrainingPeaks' formulas, the same as src/analytics/trainingLoad.ts (a test
// checks both give the same numbers): fitness = 42-day and fatigue = 7-day
// exponentially weighted averages of the daily load; form = yesterday's
// fitness minus yesterday's fatigue, i.e. how you arrive at the day, so a run
// today doesn't change today's form. loadByDay: { "YYYY-MM-DD": load }.
function pmcSeries(loadByDay, first, last) {
  const out = [];
  let ctl = 0, atl = 0;
  const d = new Date(first + "T12:00:00Z"), end = new Date(last + "T12:00:00Z");
  while (d <= end) {
    const date = d.toISOString().slice(0, 10), load = loadByDay[date] || 0;
    const tsb = ctl - atl;
    ctl += (load - ctl) / 42;
    atl += (load - atl) / 7;
    out.push({ date, load, ctl, atl, tsb });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

// ---------- Today's score (0–100) ----------
// in: {
//   todayStr,
//   today: { sleep_duration_s, sleep_score, hrv, resting_hr, body_battery_high, incomplete } or null,
//   nights: finished nights before today with a complete reading, oldest first: [{ date, hrv, resting_hr }],
//   load: { day0, day1, day2, day3 (load 0–3 days ago), week (last 7 days), chronicWeekly (weekly average of the 4 weeks before), typical (a usual run) },
//   lastRunNote: what to say about the last run,
// }
// out: { score, factors: [{ label, pts (negative = penalty), note }], hrvNights }
var NIGHT_CAP = -40; // sleep, variability, resting heart rate and Body Battery measure the same night
var HRV_CALIB_NIGHTS = 14; // 7 for the baseline + the last week to compare with it
function readiness(inp) {
  const factors = [];
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const avg = (l) => l.reduce((s, x) => s + x, 0) / l.length;
  const t = inp.today || null;
  const incomplete = isIncompleteNight(t);
  const INCOMPLETE_NOTE = "lectura incompleta del reloj anoche: no se tiene en cuenta";
  const nights = inp.nights || [];
  const L = inp.load;

  // 1) Sleep: 7.5 hours is the target; a poor score costs a little more.
  if (incomplete) {
    factors.push({ label: "Sueño", pts: 0, note: INCOMPLETE_NOTE });
  } else if (t && t.sleep_duration_s != null && t.sleep_score != null) {
    const h = t.sleep_duration_s / 3600;
    let pts = -clamp(Math.round((7.5 - h) * 10), 0, 35);
    if (t.sleep_score < 60) pts -= 5;
    const total = Math.round(t.sleep_duration_s / 60), hh = Math.floor(total / 60), mm = total % 60;
    factors.push({ label: "Sueño", pts, note: `${hh} ${hh === 1 ? "hora" : "horas"} ${mm} ${mm === 1 ? "minuto" : "minutos"} · puntaje ${t.sleep_score}` });
  } else {
    factors.push({ label: "Sueño", pts: 0, note: "sin dato de anoche" });
  }

  // 2) Recent training (yesterday full, 2 days ago half, 3 days ago a quarter,
  // today half). Only what goes beyond one usual run counts: a normal easy run
  // yesterday is part of training, not fatigue.
  const recent = L.day1 + 0.5 * L.day2 + 0.25 * L.day3 + 0.5 * L.day0;
  factors.push({
    label: "Entrenamiento reciente",
    pts: -clamp(Math.round((recent / L.typical - 1) * 12), 0, 30),
    note: recent === 0 ? "sin entrenar en los últimos 3 días" : inp.lastRunNote || "",
  });

  // 3) This week vs the 4 before. Only when the week itself was substantial:
  // coming back from a break, two short runs would read as "4.8×".
  if (L.week > L.typical * 3 && L.chronicWeekly > 0 && L.week / L.chronicWeekly > 1.5) {
    factors.push({ label: "Carga de la semana", pts: L.week / L.chronicWeekly > 2 ? -15 : -8, note: `${(L.week / L.chronicWeekly).toFixed(1)}× tu promedio semanal` });
  }

  // 4) Variability: the average of the last 7 nights against your baseline
  // (up to 28 nights before that). One night alone swings 10–15% for no
  // reason; a week's average moving is what means something.
  const todayHrv = incomplete || !t ? null : t.hrv ?? null;
  const hrvNights = nights.filter((n) => n.hrv != null);
  const cut = (() => { const d = new Date(inp.todayStr + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - 6); return d.toISOString().slice(0, 10); })();
  const recentHrv = [...hrvNights.filter((n) => n.date >= cut).map((n) => n.hrv), ...(todayHrv != null ? [todayHrv] : [])];
  const baseHrv = hrvNights.filter((n) => n.date < cut).slice(-28).map((n) => n.hrv);
  const totalHrv = hrvNights.length + (todayHrv != null ? 1 : 0);
  if (incomplete) {
    factors.push({ label: "Variabilidad cardíaca", pts: 0, note: INCOMPLETE_NOTE });
  } else if (baseHrv.length >= 7 && recentHrv.length >= 3) {
    const r = avg(recentHrv), b = avg(baseHrv);
    factors.push({ label: "Variabilidad cardíaca", pts: -clamp(Math.round((1 - r / b) * 150), 0, 25),
      note: `promedio de tus últimas ${recentHrv.length} noches ${Math.round(r)} milisegundos, tu base es ${Math.round(b)}` });
  } else {
    factors.push({ label: "Variabilidad cardíaca", pts: 0, note: `aprendiendo tu base: ${Math.min(totalHrv, HRV_CALIB_NIGHTS)} de ${HRV_CALIB_NIGHTS} noches` });
  }

  // 5) Resting heart rate vs the last 28 nights (needs 7).
  const rhrBase = nights.slice(-28).filter((n) => n.resting_hr != null).map((n) => n.resting_hr);
  if (t && t.resting_hr != null && rhrBase.length >= 7) {
    const diff = t.resting_hr - avg(rhrBase);
    if (diff >= 3) factors.push({ label: "Frecuencia cardíaca en reposo", pts: -clamp(Math.round(diff * 2), 0, 15), note: `${t.resting_hr} pulsaciones por minuto, ${diff.toFixed(0)} más que tu base` });
  }

  // 6) Body Battery peak (Garmin's own overnight recovery estimate).
  if (t && t.body_battery_high != null && t.body_battery_high < 60) {
    factors.push({ label: "Body Battery", pts: t.body_battery_high < 35 ? -15 : -8, note: `máximo de hoy ${t.body_battery_high}` });
  }

  // 7) Those four come from the same night: one bad night alone can't take
  // more than 40 points (before, it could take 90 and read as "Fatigado").
  const NIGHT = ["Sueño", "Variabilidad cardíaca", "Frecuencia cardíaca en reposo", "Body Battery"];
  const night = factors.filter((f) => NIGHT.includes(f.label)).reduce((s, f) => s + f.pts, 0);
  if (night < NIGHT_CAP) {
    factors.push({ label: "Tope de una sola noche", pts: NIGHT_CAP - night, note: "sueño, variabilidad, pulso en reposo y Body Battery miden la misma noche: juntos restan como máximo 40" });
  }

  const score = clamp(100 + factors.reduce((s, f) => s + f.pts, 0), 0, 100);
  return { score, factors, hrvNights: totalHrv };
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
  const pc = paceText;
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
  // Plain runs at your usual pace are judged against their range; only easy ones must stay easy.
  const soft = ses.kind === "Suave" || ses.key === "long" || ses.key === "extra";
  const top = soft ? "el tope de suave" : "el rango";
  if (easy && runSteps.length) {
    // On hilly routes the grade-adjusted pace (what it would be on the flat) is the fair one.
    const gap = a.gapPaceMinPerKm > 2.5 && a.gapPaceMinPerKm < 15 ? a.gapPaceMinPerKm : null;
    const r = runSteps[0].pace, p = gap || a.paceMinPerKm, what = gap ? "ritmo ajustado por desnivel" : "ritmo";
    if (p < r.fast - 0.17) { notes.push(`${what} ${pc(p)}: ${sec(r.fast - p)} más rápido que ${top} (${pc(r.fast)})${soft ? ". Los días suaves tienen que ser suaves" : ""}`); worse(soft ? "watch" : "improve"); }
    else if (p < r.fast) notes.push(`${what} ${pc(p)}, apenas por encima de ${top} (${pc(r.fast)}): bien`);
    else if (p > r.slow) notes.push(`${what} ${pc(p)}, más lento que el rango: está bien si te costó`);
    else notes.push(`${what} ${pc(p)} dentro de lo pedido (${pc(r.slow)}–${pc(r.fast)}) ✓`);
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
// On the bike ("cycling") the same steps read as pedalling: "5' suave · 35' moderado · 5' suave".
function stepsText(steps, sport) {
  if (!steps || !steps.length) return "";
  const p = paceText;
  const dur = (e) => e.type === "time" ? (e.s % 60 ? `${e.s}"` : `${e.s / 60}'`) : e.type === "distance" ? (e.m < 1000 ? `${e.m} m` : `${String(Math.round(e.m / 100) / 10).replace(".", ",")} km`) : "hasta LAP";
  const one = sport === "cycling" ? (x) =>
    x.end.type === "lap" ? (x.kind === "cooldown" ? "pedaleo suave hasta LAP" : "hasta LAP")
      : `${dur(x.end)} ${x.kind === "warmup" || x.kind === "cooldown" || /^Suave/.test(x.note || "") ? "suave" : x.kind === "recovery" ? "pedaleo suave" : "moderado"}`
    : (x) => {
    const base = x.kind === "warmup" ? `${dur(x.end)} calentamiento` : x.kind === "cooldown" ? (x.end.type === "lap" ? "vuelta a la calma (LAP)" : `${dur(x.end)} vuelta a la calma`)
      : x.kind === "recovery" ? `${dur(x.end)} ${/^Camin/.test(x.note || "") ? "caminando" : "trote"}` : dur(x.end);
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

// ---------- Stationary bike ----------
// Garmin's activity types for a bike; the stationary bike is "indoor_cycling".
// Same list as BIKE_TYPES in src/analytics/trainingLoad.ts (the tests check it).
var BIKE_TYPES = ["indoor_cycling", "cycling", "road_biking", "virtual_ride", "mountain_biking", "gravel_cycling"];
function isBike(a) {
  return !!a && BIKE_TYPES.includes(a.type);
}

// A bike session shorter than this doesn't fill a session of the plan.
var BIKE_MIN_SESSION = 15;
// A run, or a bike session long enough: what counts as a session of the plan and of the month.
function countsAsSession(a) {
  return !!a && (a.type === "running" || (isBike(a) && (a.durationMin || 0) >= BIKE_MIN_SESSION));
}

// A bike session for the watch, by time only: the bike has no distance or
// pace sensor. 5 easy minutes, the main block, 5 easy minutes (under 20
// minutes, one single block).
function bikeSteps(min) {
  const m = Math.max(5, Math.min(240, Math.round(min)));
  const main = { kind: "run", end: { type: "time", s: (m >= 20 ? m - 10 : m) * 60 }, note: "Moderado: podés hablar en frases cortas. Cadencia 80 a 90" };
  if (m < 20) return [main];
  return [
    { kind: "warmup", end: { type: "time", s: 300 }, note: "Pedaleo suave, resistencia baja" },
    main,
    { kind: "cooldown", end: { type: "time", s: 300 }, note: "Pedaleo suave para terminar" },
  ];
}

// The minutes a bike workout lasts (the steps that end by time).
function bikeStepsMinutes(steps) {
  return Math.round((steps || []).reduce((t, x) => t + (x.end && x.end.type === "time" ? x.end.s : 0), 0) / 60);
}

// Planned vs done for a bike session: the minutes. The average heart rate is
// only shown, never judged (the plan doesn't use heart rate targets).
function bikeCheck(planMin, a) {
  const min = Math.round(a.durationMin || 0);
  const ratio = min / planMin;
  const hr = a.avgHr ? ` · pulso medio ${Math.round(a.avgHr)} pulsaciones por minuto` : "";
  if (ratio < 0.8) return { tone: "improve", short: "A medias", text: `Hiciste ${min} de ${planMin} minutos de bici${hr}.` };
  if (ratio > 1.4) return { tone: "good", short: "Cumplido", text: `Hiciste ${min} minutos de bici, más de lo previsto (${planMin})${hr}.` };
  return { tone: "good", short: "Cumplido", text: `${min} minutos de bici ✓${hr}.` };
}

// The report of one bike session. in: the session a, its detail (streams,
// hrZones; null while not downloaded), the bike sessions before it (newest
// first), loadOf (the page's load per session) and planMin (the plan's
// minutes when it filled a session). Heart rate is described, never a target.
// out: { intensity, headline, findings: [[good|improve|watch, text]], cadence, drift }
function analyzeBike(a, detail, before, loadOf, planMin) {
  const findings = [];
  const min = Math.round(a.durationMin || 0);
  const med = (l) => { const s = l.filter((v) => v != null && Number.isFinite(v)).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

  // How hard: time in the heart rate zones of the watch; without them, Garmin's aerobic effect.
  const zones = (detail && detail.hrZones) || [];
  const zTot = zones.reduce((t, z) => t + (z.secs || 0), 0);
  let intensity = null;
  if (zTot > 0) {
    const share = (f) => zones.filter(f).reduce((t, z) => t + z.secs, 0) / zTot;
    intensity = share((z) => z.zone >= 4) > 0.3 ? "Intensa" : share((z) => z.zone >= 3) > 0.4 ? "Moderada" : "Suave";
  } else if (a.aerobicEffect != null) intensity = a.aerobicEffect < 2 ? "Suave" : a.aerobicEffect < 3.5 ? "Moderada" : "Intensa";
  const headline = `${intensity ? `Bici ${intensity.toLowerCase()}` : "Bici"} de ${min} minutos`;

  if (planMin) { const c = bikeCheck(planMin, a); findings.push([c.tone, `Plan: ${c.text}`]); }

  // Against your other bike sessions of a similar length (20 minutes or more, with heart rate).
  const similar = before.filter((b) => b.avgHr && (b.durationMin || 0) >= 20 && Math.abs((b.durationMin || 0) - min) <= Math.max(10, min * 0.35));
  if (a.avgHr && min >= 20 && similar.length >= 3) {
    const m = med(similar.map((b) => b.avgHr)), d = Math.round(a.avgHr - m);
    if (d <= -3) findings.push(["good", `Pulso medio ${Math.round(a.avgHr)}: ${d * -1} pulsaciones por minuto menos que tu habitual en bici (${Math.round(m)}). Si la resistencia fue la misma, es señal de mejor forma.`]);
    else if (d >= 3) findings.push(["watch", `Pulso medio ${Math.round(a.avgHr)}: ${d} pulsaciones por minuto más que tu habitual en bici (${Math.round(m)}). Más resistencia, cansancio, calor o poca hidratación lo suben.`]);
    else findings.push(["good", `Pulso medio ${Math.round(a.avgHr)}, en tu nivel habitual en bici (${Math.round(m)}).`]);
  } else if (a.avgHr) {
    findings.push(["good", `Pulso medio ${Math.round(a.avgHr)} pulsaciones por minuto. Con 3 sesiones de duración parecida vas a ver cómo se compara con tu habitual.`]);
  }

  // Cardiac drift: the middle of the session (without the first and last 5
  // minutes), second half against the first. Same effort, rising pulse.
  const st = ((detail && detail.streams) || []).filter((x) => x.hr > 40 && x.t != null);
  let drift = null;
  if (st.length >= 20 && min >= 20) {
    const end = st[st.length - 1].t;
    const mid = st.filter((x) => x.t >= 300 && x.t <= end - 300);
    if (mid.length >= 10) {
      const h = Math.floor(mid.length / 2);
      const avg = (l) => l.reduce((t, x) => t + x.hr, 0) / l.length;
      const h1 = avg(mid.slice(0, h)), h2 = avg(mid.slice(h));
      drift = Math.round(((h2 - h1) / h1) * 1000) / 10;
      if (drift > 7) findings.push(["improve", `El pulso subió ${String(drift).replace(".", ",")}% en la segunda mitad. Si mantuviste la misma resistencia, es deriva cardíaca: suele ser calor o poca hidratación, o un ritmo un poco alto para tu base.`]);
      else if (drift <= 3) findings.push(["good", `Pulso estable de principio a fin (varió ${String(drift).replace(".", ",")}% entre mitades): buen control del esfuerzo.`]);
    }
  }

  // Load against your usual bike session.
  const loads = before.filter((b) => (b.durationMin || 0) >= 20).slice(0, 10).map(loadOf);
  const typical = med(loads), load = loadOf(a);
  if (typical && loads.length >= 3) {
    if (load > typical * 1.4) findings.push(["watch", `Carga ${Math.round(load)}, más que tu bici habitual (${Math.round(typical)}): fue más exigente; tenelo en cuenta para mañana.`]);
    else if (load < typical * 0.6) findings.push(["good", `Carga ${Math.round(load)}, menos que tu bici habitual (${Math.round(typical)}): una sesión liviana, buena para recuperar.`]);
  }

  // Cadence, only when the bike sends it to the watch.
  const cads = ((detail && detail.streams) || []).map((x) => x.bikeCadence).filter((v) => v > 20);
  const cadence = cads.length >= 10 ? Math.round(cads.reduce((t, v) => t + v, 0) / cads.length) : null;
  if (cadence != null) {
    if (cadence < 75) findings.push(["improve", `Cadencia media ${cadence} pedaladas por minuto: probá 80 a 90 con un poco menos de resistencia: así cuidás más las rodillas.`]);
    else if (cadence <= 100) findings.push(["good", `Cadencia media ${cadence} pedaladas por minuto, en el rango recomendado.`]);
  }
  return { intensity, headline, findings, cadence, drift };
}

// ---------- Frase del día: how the watch thinks you feel, a sentence, and why ----------
// Last night's sleep, Body Battery, variability, resting pulse and the
// recent training say how you probably feel; with this week's sessions that
// picks the situation. The day picks one of its sentences, so it changes
// every day but stays the same all day. "why" gives the numbers behind it.
var FEELS = { energia: "Con energía", normal: "Normal", cansado: "Con poca energía" };
var MOTIVATION = {
  done: [
    "Hecho. Lo que hiciste hoy ya cuenta, y nadie te lo saca.",
    "Una sesión más en la cuenta. Así se construye la forma: de a una.",
    "Hoy cumpliste. Ahora toca lo que más se olvida: comer bien y dormir.",
  ],
  rest: [
    "Descansar también es entrenar: el cuerpo se hace más fuerte mientras se recupera.",
    "Hoy gana el que sabe parar. Mañana vas a rendir mejor.",
    "Un día de descanso a tiempo vale más que una sesión hecha a la fuerza.",
  ],
  absorb: [
    "Tu cuerpo está asimilando lo que entrenaste. Dejalo trabajar.",
    "La mejora no pasa durante el esfuerzo, pasa en los días que vienen después.",
  ],
  shortSleep: [
    "Dormiste poco: hoy la meta es moverte suave, no rendir.",
    "Con poco sueño, lo fácil es lo inteligente.",
    "Hoy vale más hacerlo fácil que no hacerlo.",
  ],
  comeback: [
    "Volver es lo más difícil, y tu cuerpo ya está listo.",
    "No hay que recuperar lo perdido: alcanza con volver hoy.",
    "Una sesión suave corta la pausa. Lo demás viene solo.",
  ],
  almost: [
    "Una más y la semana está completa.",
    "Estás a una sesión de cerrar la semana como la planeaste.",
  ],
  weekDone: [
    "Semana cumplida. Lo que sumes ahora es un regalo, no una obligación.",
    "Ya hiciste tu parte esta semana: hoy podés elegir con tranquilidad.",
  ],
  strong: [
    "Buen día para disfrutarla: el cuerpo está listo.",
    "Dormiste bien y tenés energía: es un buen día para la sesión más larga de la semana.",
    "Hoy todo suma a favor. Aprovechalo sin apurarte.",
  ],
  steady: [
    "La constancia le gana a la intensidad.",
    "No se trata de un gran día, sino de muchos días normales seguidos.",
    "Las ganas aparecen a los 10 minutos: lo difícil es solo empezar.",
  ],
};
function dayPick(list, key) {
  var h = 0;
  for (var i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return list[h % list.length];
}
function listJoin(parts) {
  return parts.length <= 1 ? parts.join("") : parts.slice(0, -1).join(", ") + " y " + parts[parts.length - 1];
}
// f: { day, score, sleepH, sleepScore, bodyBattery, hrvLow, rhrHigh, heavyTraining,
//      trainedToday, sessionsWeek, daysSince, streak }
function dailyMotivation(f) {
  var s = f.score, sh = f.sleepH, bb = f.bodyBattery;
  var shortSleep = sh != null && sh < 6;
  var tired = (s != null && s < 50) || shortSleep || (bb != null && bb < 35) || (f.hrvLow && f.rhrHigh);
  var fresh = !tired && s != null && s >= 80 && (sh == null || sh >= 7) && (bb == null || bb >= 65);
  var feel = tired ? "cansado" : fresh ? "energia" : "normal";

  // What the watch saw, in words.
  var facts = [];
  if (sh != null) {
    var tot = Math.round(sh * 60), hh = Math.floor(tot / 60), mm = tot % 60;
    facts.push("dormiste " + hh + " " + (hh === 1 ? "hora" : "horas") + (mm ? " " + mm + " " + (mm === 1 ? "minuto" : "minutos") : "") + (f.sleepScore != null ? " (puntaje de sueño " + f.sleepScore + ")" : ""));
  }
  if (bb != null) facts.push("tu Body Battery llegó a " + bb);
  if (f.hrvLow) facts.push("tu variabilidad cardíaca está por debajo de tu base");
  if (f.rhrHigh) facts.push("tu pulso en reposo está más alto que lo habitual");
  if (f.heavyTraining) facts.push("venís de días con bastante entrenamiento");
  var seen = facts.length ? listJoin(facts) : "no hay datos de anoche";
  seen = seen.charAt(0).toUpperCase() + seen.slice(1) + (s != null ? ": tu recuperación da " + s + " de 100. " : ". ");

  var kind, why;
  if (f.trainedToday) {
    kind = "done";
    why = "Hoy ya entrenaste" + (f.sessionsWeek ? " y llevás " + f.sessionsWeek + " de 3 sesiones esta semana" : "") + ". Después de entrenar, lo que más ayuda es comer bien y dormir.";
  } else if (tired && f.heavyTraining && !shortSleep) {
    kind = "absorb";
    why = seen + "El cansancio viene del entrenamiento: hoy descanso o 20 a 30 minutos muy suaves de bici, y mañana vas a estar mejor.";
  } else if (shortSleep && (s == null || s >= 50)) {
    kind = "shortSleep";
    why = seen + "Con menos de 6 horas de sueño el cuerpo rinde menos y se recupera peor. Si entrenás, que sea suave: 30 minutos de bici o una carrera tranquila.";
  } else if (tired) {
    kind = "rest";
    why = seen + "Todo indica que hoy tenés poca energía. Entrenar fuerte suma poco y cuesta mucho: descansá o hacé algo muy suave.";
  } else if (f.daysSince != null && f.daysSince >= 4) {
    kind = "comeback";
    why = seen + "Hace " + f.daysSince + " días que no entrenás y estás descansado. No hace falta compensar: una sesión suave hoy ya rompe la pausa.";
  } else if (f.sessionsWeek >= 3) {
    kind = "weekDone";
    why = seen + "Esta semana ya hiciste " + f.sessionsWeek + " sesiones, la meta del plan. La cuarta es opcional.";
  } else if (f.sessionsWeek === 2) {
    kind = "almost";
    why = seen + "Llevás 2 de 3 sesiones esta semana. Puede ser corriendo o 45 minutos de bici, lo que tengas más ganas.";
  } else if (fresh) {
    kind = "strong";
    why = seen + "Estás recuperado, y es cuando mejor aprovecha el cuerpo el entrenamiento.";
  } else {
    kind = "steady";
    why = seen + (f.streak > 1 ? "Llevás " + f.streak + " semanas seguidas entrenando: eso es lo que de verdad te hace mejorar." : "El progreso viene de sumar semanas, no de un día perfecto.");
  }
  return { kind: kind, feel: feel, feelLabel: FEELS[feel], phrase: dayPick(MOTIVATION[kind], f.day + kind), why: why };
}

// ---------- "Armar otro entrenamiento": any workout you choose, not only the plan's ----------
// Everything here ends up in Garmin's step format (src/workouts/structured.ts
// validates it again before it reaches Garmin, with the same limits).

// "5:30", "5.30" or "5'30" → 5.5 minutes per kilometre; "5,5" or "6" as decimals.
// null when it isn't a running pace (2:30 to 15:00 per kilometre).
function parsePace(s) {
  const t = String(s == null ? "" : s).trim();
  const m = t.match(/^(\d{1,2})[:.'](\d{1,2})$/);
  let v;
  if (m) { if (+m[2] >= 60) return null; v = +m[1] + +m[2] / 60; }
  else if (/^\d{1,2}(?:,\d+)?$/.test(t)) v = Number(t.replace(",", "."));
  else return null;
  return v >= 2.5 && v <= 15 ? v : null;
}

// The watch alerts when you're more than 6 seconds per kilometre off the chosen pace.
var PACE_MARGIN_MIN = 0.1; // var, like WORKOUT_TYPES: visible to the tests' sandbox too
function paceAround(p) {
  const r = (x) => Math.round(x * 100) / 100;
  return { slow: r(Math.min(15, p + PACE_MARGIN_MIN)), fast: r(Math.max(2.5, p - PACE_MARGIN_MIN)) };
}

var WORKOUT_TYPES = [
  { key: "carrera", label: "Carrera", about: "Una salida continua: por distancia, por tiempo o libre, con o sin ritmo objetivo." },
  { key: "pasadas", label: "Pasadas", about: "Series rápidas por distancia o por tiempo, con recuperación entre cada una." },
  { key: "ritmo", label: "Ritmo sostenido", about: "Un bloque largo a un ritmo firme y parejo, entre calentamiento y vuelta a la calma." },
  { key: "progresivo", label: "Progresivo", about: "Arrancás suave y terminás más rápido." },
  { key: "fartlek", label: "Fartlek", about: "Cambios de ritmo por tiempo: rápido y trote, alternando." },
  { key: "cuestas", label: "Cuestas", about: "Subidas a buen ritmo por tiempo, bajando al trote. Fuerza y técnica." },
  { key: "bici", label: "Bici", about: "Bici estática por tiempo, sin ritmo: se guía por esfuerzo y por la cadencia que muestra la bici. En el reloj, empezala desde la actividad \"Bici indoor\"." },
];

// Starting values for each type, from your usual pace (minutes per kilometre).
function workoutDefaults(type, habit) {
  const h = habit || 6;
  switch (type) {
    case "carrera": return { end: "distance", km: 5, min: 30, paceMode: "easy", pace: paceText(h) };
    case "pasadas": return { warmMin: 10, times: 6, workBy: "distance", workM: 400, workS: 90, pace: paceText(Math.max(3, h - 0.75)), recBy: "time", recS: 90, recM: 200, recWalk: false, coolMin: 0 };
    case "fartlek": return { warmMin: 10, times: 6, workBy: "time", workM: 400, workS: 60, pace: paceText(Math.max(3, h - 0.5)), recBy: "time", recS: 120, recM: 300, recWalk: false, coolMin: 0 };
    case "cuestas": return { warmMin: 10, times: 6, workBy: "time", workM: 150, workS: 45, pace: "", recBy: "time", recS: 90, recM: 150, recWalk: false, coolMin: 0 };
    case "ritmo": return { warmMin: 10, blockBy: "time", km: 4, min: 20, pace: paceText(Math.max(3, h - 0.35)), coolMin: 0 };
    case "progresivo": return { km: 6, part: "third", pace: paceText(Math.max(3, h - 0.3)) };
    case "bici": return { min: 45, effort: "moderate" };
  }
  return {};
}

// "400 m", "1,5 km", "45"", "2'", "1' 30"" — compact, for the name on the watch.
function stepLength(by, m, s) {
  if (by === "distance") return m < 1000 ? `${m} m` : `${String(Math.round(m / 100) / 10).replace(".", ",")} km`;
  return s < 60 ? `${s}"` : s % 60 ? `${Math.floor(s / 60)}' ${s % 60}"` : `${s / 60}'`;
}

// o: the form's values (strings are fine); base: { habit, easy: { slow, fast } }.
// Returns { name, how, steps, km, min, problems }: km and min are estimates
// (null when the end is open, "until you press LAP").
function buildCustomWorkout(o, base) {
  const problems = [];
  const habit = (base && base.habit) || 6;
  const easy = (base && base.easy) || paceAround(habit + 0.9);
  const num = (v, lo, hi, what, integer) => {
    const n = Number(String(v == null ? "" : v).replace(",", "."));
    if (!Number.isFinite(n) || n < lo || n > hi || (integer && !Number.isInteger(n))) { problems.push(what); return null; }
    return n;
  };
  const pace = (v, what, optional) => {
    if (optional && String(v == null ? "" : v).trim() === "") return null;
    const p = parsePace(v);
    if (p == null) problems.push(what);
    return p;
  };
  const steps = [];
  const kmTxt = (km) => String(Math.round(km * 10) / 10).replace(".", ",");
  let name = "", how = "";
  const warm = (min) => { if (min) steps.push({ kind: "warmup", end: { type: "time", s: Math.round(min * 60) }, note: "Trote suave para entrar en calor" }); };
  const cool = (min) => steps.push(min
    ? { kind: "cooldown", end: { type: "time", s: Math.round(min * 60) }, note: "Trote suave para terminar" }
    : { kind: "cooldown", end: { type: "lap" }, note: "Trote suave. Apretá LAP para terminar." });
  const warmMin = () => num(o.warmMin, 0, 60, "el calentamiento va de 0 a 60 minutos", false);
  const coolMin = () => num(o.coolMin, 0, 60, "la vuelta a la calma va de 0 a 60 minutos", false);
  const alertNote = " El reloj te avisa si te vas más de 6 segundos por kilómetro del ritmo.";

  switch (o.type) {
    case "carrera": {
      const end = o.end === "time" ? "time" : o.end === "lap" ? "lap" : "distance";
      const km = end === "distance" ? num(o.km, 0.5, 50, "la distancia va de 0,5 a 50 kilómetros") : null;
      const min = end === "time" ? num(o.min, 5, 240, "el tiempo va de 5 a 240 minutos") : null;
      const mode = o.paceMode === "custom" ? "custom" : o.paceMode === "none" ? "none" : "easy";
      const p = mode === "custom" ? pace(o.pace, "escribí el ritmo como minutos:segundos, por ejemplo 5:30") : null;
      const target = mode === "easy" ? easy : p != null ? paceAround(p) : undefined;
      const stepEnd = end === "distance" ? { type: "distance", m: Math.round((km || 0) * 1000) } : end === "time" ? { type: "time", s: Math.round((min || 0) * 60) } : { type: "lap" };
      const note = (mode === "easy" ? "Suave: tenés que poder hablar" : p != null ? `Ritmo ${paceText(p)} por kilómetro` : "A tu ritmo") + (end === "lap" ? ". Apretá LAP para terminar." : "");
      steps.push({ kind: "run", end: stepEnd, ...(target ? { pace: target } : {}), note });
      const len = end === "distance" ? `${kmTxt(km || 0)} km` : end === "time" ? `${min}'` : "libre";
      name = mode === "easy" ? `Suave ${len}` : p != null ? `Carrera ${len} a ${paceText(p)}` : `Carrera ${len}`;
      how = (mode === "easy" ? `Ritmo cómodo, entre ${paceText(easy.slow)} y ${paceText(easy.fast)} por kilómetro: tenés que poder hablar.`
        : p != null ? `Todo a ${paceText(p)} por kilómetro.${alertNote}` : "A tu ritmo, sin objetivo.") + (end === "lap" ? " Terminás cuando quieras apretando LAP." : "");
      break;
    }
    case "pasadas": case "fartlek": case "cuestas": {
      const w = warmMin();
      const times = num(o.times, 1, 30, "las repeticiones van de 1 a 30", true);
      const workBy = o.workBy === "time" ? "time" : "distance";
      const workM = workBy === "distance" ? num(o.workM, 100, 5000, "cada repetición va de 100 a 5.000 metros", true) : null;
      const workS = workBy === "time" ? num(o.workS, 10, 1800, "cada repetición va de 10 a 1.800 segundos", true) : null;
      const p = o.type === "cuestas" ? null : pace(o.pace, "escribí el ritmo como minutos:segundos (o dejalo vacío para ir a sensación)", true);
      const recBy = o.recBy === "distance" ? "distance" : "time";
      const recS = recBy === "time" ? num(o.recS, 0, 900, "la recuperación va de 0 a 900 segundos", true) : null;
      const recM = recBy === "distance" ? num(o.recM, 0, 2000, "la recuperación va de 0 a 2.000 metros", true) : null;
      const walk = o.type !== "cuestas" && (o.recWalk === true || o.recWalk === "on");
      const c = coolMin();
      warm(w);
      const runNote = o.type === "cuestas" ? "Subida a buen ritmo, pasos cortos" : p != null ? `${o.type === "fartlek" ? "Rápido" : "Pasada"} a ${paceText(p)} por kilómetro` : o.type === "fartlek" ? "Rápido pero controlado" : "Pasada rápida pero controlada";
      const inner = [{ kind: "run", end: workBy === "distance" ? { type: "distance", m: workM || 0 } : { type: "time", s: workS || 0 }, ...(p != null ? { pace: paceAround(p) } : {}), note: runNote }];
      const recLen = recBy === "time" ? recS : recM;
      if (recLen) {
        // Garmin's shortest step is 10 seconds or 100 metres.
        if ((recBy === "time" && recLen < 10) || (recBy === "distance" && recLen < 100)) problems.push(recBy === "time" ? "la recuperación es 0 o al menos 10 segundos" : "la recuperación es 0 o al menos 100 metros");
        inner.push({ kind: "recovery", end: recBy === "time" ? { type: "time", s: recLen } : { type: "distance", m: recLen }, note: o.type === "cuestas" ? "Bajá al trote" : walk ? "Caminá" : "Trote suave" });
      }
      steps.push({ kind: "repeat", times: times || 1, steps: inner });
      cool(c);
      const label = WORKOUT_TYPES.find((t) => t.key === o.type).label;
      const len = stepLength(workBy, workM, workS);
      name = `${label} ${times || ""}x${len}${p != null ? ` a ${paceText(p)}` : ""}`; // plain "x": the watch's font, like the plan's "Fartlek 6x1'"
      const rec = recLen ? ` con ${stepLength(recBy, recM, recS)} ${o.type === "cuestas" ? "bajando al trote" : walk ? "caminando" : "de trote"} entre cada una` : " sin pausa entre cada una";
      how = `${w ? `${w}' de calentamiento suave + ` : ""}${times || ""} × ${len}${o.type === "cuestas" ? " en subida" : ""} ${p != null ? `a ${paceText(p)} por kilómetro` : "rápido pero controlado"}${rec} + vuelta a la calma${c ? ` de ${c}'` : " hasta que apretes LAP"}.${p != null ? alertNote : ""}`;
      break;
    }
    case "ritmo": {
      const w = warmMin();
      const by = o.blockBy === "distance" ? "distance" : "time";
      const km = by === "distance" ? num(o.km, 1, 30, "el bloque va de 1 a 30 kilómetros") : null;
      const min = by === "time" ? num(o.min, 5, 120, "el bloque va de 5 a 120 minutos") : null;
      const p = pace(o.pace, "escribí el ritmo del bloque como minutos:segundos, por ejemplo 5:10");
      const c = coolMin();
      warm(w);
      steps.push({ kind: "run", end: by === "distance" ? { type: "distance", m: Math.round((km || 0) * 1000) } : { type: "time", s: Math.round((min || 0) * 60) },
        ...(p != null ? { pace: paceAround(p) } : {}), note: p != null ? `Ritmo firme y parejo: ${paceText(p)} por kilómetro` : "Ritmo firme y parejo" });
      cool(c);
      const len = by === "distance" ? `${kmTxt(km || 0)} km` : `${min || ""}'`;
      name = `Ritmo sostenido ${len}${p != null ? ` a ${paceText(p)}` : ""}`;
      how = `${w ? `${w}' de calentamiento suave + ` : ""}${len} ${p != null ? `a ${paceText(p)} por kilómetro` : "a ritmo firme"}, parejo de principio a fin + vuelta a la calma${c ? ` de ${c}'` : " hasta que apretes LAP"}.${p != null ? alertNote : ""}`;
      break;
    }
    case "progresivo": {
      const km = num(o.km, 2, 42, "la distancia va de 2 a 42 kilómetros");
      const share = o.part === "half" ? 1 / 2 : 1 / 3;
      const p = pace(o.pace, "escribí el ritmo del final como minutos:segundos, por ejemplo 5:20");
      const total = Math.round((km || 0) * 1000), fast = Math.round(total * share);
      steps.push({ kind: "run", end: { type: "distance", m: total - fast }, pace: easy, note: "Arrancá suave" });
      steps.push({ kind: "run", end: { type: "distance", m: fast }, ...(p != null ? { pace: paceAround(p) } : {}), note: p != null ? `Subí a ${paceText(p)} por kilómetro, sin llegar al máximo` : "Ritmo firme, sin llegar al máximo" });
      name = `Progresivo ${kmTxt(km || 0)} km${p != null ? ` a ${paceText(p)}` : ""}`;
      how = `Arrancá suave (entre ${paceText(easy.slow)} y ${paceText(easy.fast)} por kilómetro) y en ${share === 1 / 2 ? "la última mitad" : "el último tercio"} subí a ${p != null ? `${paceText(p)} por kilómetro` : "ritmo firme"}, sin llegar al máximo.${p != null ? alertNote : ""}`;
      break;
    }
    case "bici": {
      const min = num(o.min, 10, 240, "la bici va de 10 a 240 minutos", true);
      const easyRide = o.effort === "easy";
      bikeSteps(min || 10).forEach((x) => steps.push(x.kind === "run" && easyRide ? { ...x, note: "Suave: tenés que poder hablar sin esfuerzo" } : x));
      name = `${easyRide ? "Bici suave" : "Bici"} ${min || ""} min`;
      how = easyRide
        ? `${min || ""} minutos de bici estática, todo suave: tenés que poder hablar sin esfuerzo. Resistencia baja y cadencia cómoda, de 80 a 90 pedaladas por minuto.`
        : `${min || ""} minutos de bici estática${min >= 20 ? `: 5 suaves para entrar en calor, ${min - 10} a ritmo moderado y 5 suaves para terminar` : " a ritmo moderado"}. Moderado es poder hablar en frases cortas, con una cadencia de 80 a 90 pedaladas por minuto. Si se vuelve fácil, subí un nivel de resistencia.`;
      return { name: name.slice(0, 40), how: how.slice(0, 900), steps, sport: "cycling", km: 0, min: min || 0, open: false, problems };
    }
    default:
      problems.push("elegí qué querés hacer");
  }

  // Estimates: a step with a pace target at the middle of its range; without one,
  // fast parts at your usual pace, easy parts at the easy pace, walking at 11:00.
  let meters = 0, seconds = 0, open = false;
  const mid = (r) => (r.slow + r.fast) / 2;
  const add = (x, n) => {
    const p = x.pace ? mid(x.pace) : x.kind === "run" ? habit : /^Camin/.test(x.note || "") ? 11 : mid(easy);
    if (x.end.type === "lap") { open = true; return; }
    const m = x.end.type === "distance" ? x.end.m : (x.end.s / 60 / p) * 1000;
    const s = x.end.type === "time" ? x.end.s : (x.end.m / 1000) * p * 60;
    meters += m * n; seconds += s * n;
  };
  for (const x of steps) { if (x.kind === "repeat") x.steps.forEach((y) => add(y, x.times)); else add(x, 1); }
  const onlyOpen = open && meters === 0;
  return {
    name: name.slice(0, 40),
    how: how.slice(0, 900),
    steps,
    km: onlyOpen ? null : Math.round(meters / 100) / 10,
    min: onlyOpen ? null : Math.round(seconds / 60),
    open,
    problems,
  };
}
