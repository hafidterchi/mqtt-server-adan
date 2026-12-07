const express = require('express');
const mqtt = require('mqtt');
const adhan = require('adhan');

const cfg = {
  city: process.env.CITY || 'Paris',
  lat: parseFloat(process.env.LAT || '48.8566'),
  lon: parseFloat(process.env.LON || '2.3522'),
  tz: process.env.TZ || 'Europe/Paris',
  method: (process.env.METHOD || 'UOIF').toUpperCase(),
  mqttUrl: process.env.MQTT_URL || 'mqtt://mosquitto:1883',
  mqttUser: process.env.MQTT_USER || undefined,
  mqttPass: process.env.MQTT_PASS || undefined,
  base: process.env.MQTT_TOPIC_BASE || 'salat',
  port: parseInt(process.env.PORT || '3000', 10),
  mawaqit: process.env.MAWAQIT_URL || '',
};

const PRAYERS = [
  ['fajr', 'Fajr'], ['sunrise', 'Chourouk'], ['dhuhr', 'Dhuhr'],
  ['asr', 'Asr'], ['maghrib', 'Maghrib'], ['isha', 'Isha'],
];

function params() {
  let p;
  if (cfg.method === 'UOIF') { p = adhan.CalculationMethod.Other(); p.fajrAngle = 12; p.ishaAngle = 12; }
  else if (adhan.CalculationMethod[cfg.method]) p = adhan.CalculationMethod[cfg.method]();
  else p = adhan.CalculationMethod.MuslimWorldLeague();
  return p;
}

const fmt = new Intl.DateTimeFormat('fr-FR', { timeZone: cfg.tz, hour: '2-digit', minute: '2-digit', hour12: false });
const dayKey = d => new Intl.DateTimeFormat('en-CA', { timeZone: cfg.tz }).format(d);

// ---- Source Mawaqit (page de la mosquée) ----
let maw = null; // { name, times, calendar }
function mawUrl() {
  if (!cfg.mawaqit) return '';
  return cfg.mawaqit.startsWith('http') ? cfg.mawaqit : `https://mawaqit.net/fr/${cfg.mawaqit}`;
}
function extractConf(html) {
  const i = html.search(/confData\s*=\s*\{/);
  if (i < 0) throw new Error('confData introuvable');
  const start = html.indexOf('{', i);
  let depth = 0, inStr = false, esc = false;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(html.slice(start, j + 1));
  }
  throw new Error('confData incomplet');
}
async function refreshMawaqit() {
  const url = mawUrl(); if (!url) return;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36', 'Accept-Language': 'fr' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const c = extractConf(await r.text());
    if (!Array.isArray(c.times) || c.times.length < 5) throw new Error('times invalides');
    maw = { name: c.name || c.label || cfg.mawaqit, times: c.times, calendar: c.calendar };
    console.log('Mawaqit OK:', maw.name, maw.times.join(' '));
    publishPlanning();
  } catch (e) { console.error('Mawaqit erreur (repli sur calcul local si pas de cache):', e.message); }
}
function tzOffsetMs(utcMs) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: cfg.tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(utcMs)).map(x => [x.type, x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - utcMs;
}
function zoned(dayStr, hhmm) {
  const [y, m, d] = dayStr.split('-').map(Number); const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - tzOffsetMs(guess); t = guess - tzOffsetMs(t);
  return new Date(t);
}
function mawTimes(date) {
  const day = dayKey(date); const [, m, d] = day.split('-').map(Number);
  let arr = maw.calendar?.[m - 1]?.[String(d)];
  if (!arr && day === dayKey(new Date())) arr = maw.times;
  if (!arr || arr.length < 6) arr = null;
  if (!arr && maw.times.length === 5) arr = null;
  return arr ? arr.map(t => zoned(day, t)) : null;
}

function timesFor(date) {
  if (maw) {
    const ds = mawTimes(date);
    if (ds) return PRAYERS.map(([key, label], i) => ({ key, label, date: ds[i], time: fmt.format(ds[i]), iso: ds[i].toISOString() }));
  }
  const t = new adhan.PrayerTimes(new adhan.Coordinates(cfg.lat, cfg.lon), date, params());
  return PRAYERS.map(([key, label]) => ({ key, label, date: t[key], time: fmt.format(t[key]), iso: t[key].toISOString() }));
}

function planning(days = 7) {
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.now() + i * 864e5);
    out.push({ day: dayKey(d), prayers: timesFor(d).map(({ date, ...r }) => r) });
  }
  return out;
}

// ---- MQTT ----
const client = mqtt.connect(cfg.mqttUrl, { username: cfg.mqttUser, password: cfg.mqttPass, reconnectPeriod: 3000 });
let mqttOk = false;
client.on('connect', () => { mqttOk = true; console.log('MQTT connecté', cfg.mqttUrl); publishPlanning(); });
client.on('close', () => { mqttOk = false; });
client.on('error', e => console.error('MQTT erreur:', e.message));

const clients = new Set();
const history = [];
function log(evt) {
  history.unshift(evt); history.length = Math.min(history.length, 50);
  for (const r of clients) r.write(`data: ${JSON.stringify(evt)}\n\n`);
}

function publishPlanning() {
  if (!mqttOk) return;
  client.publish(`${cfg.base}/planning`, JSON.stringify(planning(1)[0]), { retain: true });
}

function fire(p, test = false) {
  const payload = { prayer: p.key, label: p.label, time: p.time, city: cfg.city, fired_at: new Date().toISOString(), test };
  const body = JSON.stringify(payload);
  if (mqttOk) {
    client.publish(`${cfg.base}/${p.key}`, body);
    client.publish(`${cfg.base}/event`, body);
    client.publish(`${cfg.base}/state`, p.key, { retain: true });
  }
  log({ ...payload, published: mqttOk });
  console.log('Publié', p.key, p.time, mqttOk ? '' : '(MQTT hors ligne)');
}

// Tick chaque seconde : publie si l'heure est atteinte (tolérance 60 s, anti-doublon)
const fired = new Set();
setInterval(() => {
  const now = Date.now();
  for (const p of timesFor(new Date())) {
    const id = `${dayKey(p.date)}-${p.key}`;
    const late = now - p.date.getTime();
    if (late >= 0 && late < 60000 && !fired.has(id)) { fired.add(id); fire(p); }
  }
  if (fired.size > 100) fired.clear();
}, 1000);
setInterval(publishPlanning, 3600e3);

// ---- Web ----
const app = express();
app.use(express.static('public'));
app.get('/api/planning', (req, res) => res.json({
  city: cfg.city, tz: cfg.tz, method: maw ? `Mawaqit — ${maw.name}` : cfg.method, source: maw ? 'mawaqit' : 'calcul', mqtt: mqttOk, base: cfg.base, days: planning(7), history,
}));
app.post('/api/test/:prayer', (req, res) => {
  const p = timesFor(new Date()).find(x => x.key === req.params.prayer);
  if (!p) return res.status(404).json({ error: 'prière inconnue' });
  fire(p, true); res.json({ ok: true });
});
app.get('/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders(); clients.add(res);
  req.on('close', () => clients.delete(res));
});
refreshMawaqit(); setInterval(refreshMawaqit, 6 * 3600e3);
app.listen(cfg.port, () => console.log(`Web sur :${cfg.port} — ${cfg.city} (${cfg.method})`));
