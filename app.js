'use strict';

const APP_VERSION = 'v8';
const DAY_KEY = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_LABEL = ['niedziela', 'poniedziałek', 'wtorek', 'środa', 'czwartek', 'piątek', 'sobota'];
const WEEKDAY_KEYS = new Set(['monday', 'tuesday', 'wednesday', 'thursday', 'friday']);

// Resolve a day's schedule with fallback to legacy 'weekday' key for weekdays.
function scheduleFor(schedule, dayKeyStr) {
  if (Array.isArray(schedule[dayKeyStr])) return schedule[dayKeyStr];
  if (WEEKDAY_KEYS.has(dayKeyStr) && Array.isArray(schedule.weekday)) return schedule.weekday;
  return [];
}

// Default locations: home in Gorzelin (toLubin direction), office in Lubin (toGorzelin).
// `coords` is optional {lat, lng}; used by "Tu jestem" auto-pick. Capture via
// the "📍 Zapisz pozycję" button in the location editor.
const DEFAULT_LOCATIONS = [
  { id: 'home',   name: 'Dom',   city: 'Gorzelin', address: 'Gorzelin',
    walk: { bus: 2, train: 10 }, coords: null },
  { id: 'office', name: 'Biuro', city: 'Lubin',    address: 'Drzymały 15, Lubin',
    walk: { bus: null, train: 12 }, coords: null },
];

const DEFAULT_CONFIG = {
  margin: 3,
  locations: structuredClone(DEFAULT_LOCATIONS),
  currentLocationId: 'home',
  busStopGorzelin: 'Gorzelin Pętla',
  busStopLubin: '',
  trainStation: 'Gorzelin',
  trainTarget: 'Lubin Główny',
  showLog: false,
};

const state = {
  cfg: structuredClone(DEFAULT_CONFIG),
  bus: null,
  kd: null,
  log: [],
  pendingDeparture: null,
};

// Map a city to its direction key.
function directionForCity(city) {
  return city === 'Gorzelin' ? 'toLubin' : 'toGorzelin';
}

function currentLocation() {
  return state.cfg.locations.find(l => l.id === state.cfg.currentLocationId)
      || state.cfg.locations[0];
}

function migrateLegacy(raw) {
  // Old schema had top-level busWalk/trainWalk/direction; new has locations[].
  if (raw && Array.isArray(raw.locations)) return raw;
  const home = structuredClone(DEFAULT_LOCATIONS[0]);
  const office = structuredClone(DEFAULT_LOCATIONS[1]);
  if (raw) {
    if (typeof raw.busWalk === 'number')   home.walk.bus = raw.busWalk;
    if (typeof raw.trainWalk === 'number') home.walk.train = raw.trainWalk;
  }
  return {
    margin: raw?.margin ?? 3,
    locations: [home, office],
    currentLocationId: raw?.direction === 'toGorzelin' ? 'office' : 'home',
    busStopGorzelin: raw?.busStopGorzelin ?? 'Gorzelin Pętla',
    busStopLubin: raw?.busStopLubin ?? '',
    trainStation: raw?.trainStation ?? 'Gorzelin',
    trainTarget: raw?.trainTarget ?? 'Lubin Główny',
    showLog: raw?.showLog ?? false,
  };
}

function loadConfig() {
  try {
    const raw = localStorage.getItem('trasy.cfg');
    if (raw) state.cfg = { ...DEFAULT_CONFIG, ...migrateLegacy(JSON.parse(raw)) };
  } catch {}
  try { state.log = JSON.parse(localStorage.getItem('trasy.log') || '[]'); }
  catch { state.log = []; }
  try { state.pendingDeparture = JSON.parse(localStorage.getItem('trasy.pending') || 'null'); }
  catch { state.pendingDeparture = null; }
}

function saveConfig()  { localStorage.setItem('trasy.cfg', JSON.stringify(state.cfg)); }
function saveLog()     { localStorage.setItem('trasy.log', JSON.stringify(state.log)); }
function savePending() {
  if (state.pendingDeparture) localStorage.setItem('trasy.pending', JSON.stringify(state.pendingDeparture));
  else localStorage.removeItem('trasy.pending');
}

// Haversine distance in meters between two {lat, lng} points.
function haversineMeters(a, b) {
  const R = 6371000;
  const toRad = (d) => d * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function getPosition(timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject(new Error('Geolokalizacja niedostępna w przeglądarce.'));
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy }),
      (err) => reject(err),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 30000 },
    );
  });
}

function nearestLocation(coords) {
  let best = null;
  for (const loc of state.cfg.locations) {
    if (!loc.coords) continue;
    const d = haversineMeters(coords, loc.coords);
    if (!best || d < best.distance) best = { loc, distance: d };
  }
  return best;
}

function showToast(msg, kind = 'info', ms = 3500) {
  const t = document.getElementById('toast');
  if (!t) return alert(msg);
  t.textContent = msg;
  t.className = 'toast ' + kind;
  t.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => { t.hidden = true; }, ms);
}

function timeToMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}
function minutesToHHMM(mins) {
  mins = ((mins % 1440) + 1440) % 1440;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
function dayKey(date) { return DAY_KEY[date.getDay()]; }

async function loadData() {
  const [bus, kd] = await Promise.all([
    fetch('data/bus105.json').then(r => r.json()),
    fetch('data/kd.json').then(r => r.json()),
  ]);
  state.bus = bus;
  state.kd = kd;
}

function getNextDepartures(directionData, now, walkMin, marginMin, count = 3) {
  const schedule = directionData.schedule;
  const todayKey = dayKey(now);
  const tomorrow = new Date(now.getTime() + 86400000);
  const tmrwKey = dayKey(tomorrow);

  const nowMins = now.getHours() * 60 + now.getMinutes();
  const travelMin = directionData.travel_minutes || 0;
  const results = [];

  for (const t of scheduleFor(schedule, todayKey)) {
    const depMins = timeToMinutes(t);
    if (depMins < nowMins - 5) continue;
    results.push(buildDep(t, depMins, walkMin, marginMin, travelMin, nowMins, true));
    if (results.length >= count) break;
  }
  if (results.length < count) {
    for (const t of scheduleFor(schedule, tmrwKey)) {
      const depMins = timeToMinutes(t) + 1440;
      results.push(buildDep(t, depMins, walkMin, marginMin, travelMin, nowMins, false));
      if (results.length >= count) break;
    }
  }
  return results;
}

function buildDep(timeStr, depMins, walkMin, marginMin, travelMin, nowMins, isToday) {
  const leaveBy = depMins - walkMin;
  const safeLeaveBy = depMins - walkMin - marginMin;
  const arriveMins = depMins + travelMin;
  let status;
  if (nowMins <= safeLeaveBy) status = 'ok';
  else if (nowMins <= leaveBy) status = 'soon';
  else if (nowMins < depMins) status = 'urgent';
  else status = 'miss';
  return {
    depStr: timeStr,
    leaveByStr: minutesToHHMM(leaveBy),
    arriveStr: minutesToHHMM(arriveMins),
    depMins, leaveBy, safeLeaveBy,
    minutesUntilLeave: safeLeaveBy - nowMins,
    minutesUntilLast: leaveBy - nowMins,
    minutesUntilDep: depMins - nowMins,
    status, isToday,
  };
}

function renderDepartures(listEl, deps, walkMin) {
  listEl.innerHTML = '';
  if (walkMin == null) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Brak czasu dojścia w ustawieniach dla tej lokalizacji';
    listEl.appendChild(li);
    return;
  }
  if (!deps.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Brak odjazdów w rozkładzie';
    listEl.appendChild(li);
    return;
  }
  for (const d of deps) {
    const li = document.createElement('li');
    li.className = 'dep' + (d.status === 'urgent' ? ' urgent' : d.status === 'soon' ? ' soon' : d.status === 'miss' ? ' miss' : '');
    const leave = document.createElement('span');   leave.className = 'leave';    leave.textContent = d.leaveByStr;
    const mid   = document.createElement('span');   mid.className   = 'arrow';    mid.textContent = `wyjdź → ${d.depStr}`;
    const arrive= document.createElement('span');   arrive.className= 'arrive';   arrive.textContent = `przyj. ${d.arriveStr}`;
    const cnt   = document.createElement('span');   cnt.className   = 'countdown';cnt.textContent = countdownText(d);
    li.append(leave, mid, arrive, cnt);
    if (!d.isToday) li.title = 'jutro';
    listEl.appendChild(li);
  }
}

function countdownText(d) {
  const m = d.minutesUntilLeave;
  if (d.status === 'miss') return 'spóźnione';
  if (d.status === 'urgent') {
    const lateBy = -d.minutesUntilLast;
    return lateBy > 0 ? `za późno o ${lateBy} min` : 'biegnij teraz!';
  }
  if (d.status === 'soon') return `wyjdź teraz (margines 0)`;
  if (m < 60) return `wyjdź za ${m} min`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `wyjdź za ${h}h ${mm}m`;
}

function renderAll() {
  const now = new Date();
  document.getElementById('now').textContent =
    `${now.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })} · ${DAY_LABEL[now.getDay()]}`;

  renderLocationTabs();

  if (!state.bus || !state.kd) return;
  const loc = currentLocation();
  const dir = directionForCity(loc.city);

  const busDir = state.bus.directions[dir];
  const kdDir  = state.kd.directions[dir];

  document.getElementById('busStop').textContent = busDir.label;
  document.getElementById('trainStop').textContent = kdDir.label;

  const busWalk   = loc.walk?.bus;
  const trainWalk = loc.walk?.train;

  document.getElementById('busWalk').textContent   = (busWalk   == null) ? '?' : busWalk;
  document.getElementById('trainWalk').textContent = (trainWalk == null) ? '?' : trainWalk;
  document.getElementById('locFrom').textContent = `start: ${loc.name} (${loc.address || loc.city})`;

  updateKdLiveLink(now, dir);
  updateBusLiveLink(now, dir);

  const busDeps = (busWalk   == null) ? [] : getNextDepartures(busDir, now, busWalk,   state.cfg.margin, 3);
  const kdDeps  = (trainWalk == null) ? [] : getNextDepartures(kdDir,  now, trainWalk, state.cfg.margin, 3);

  renderDepartures(document.getElementById('busList'),   busDeps,  busWalk);
  renderDepartures(document.getElementById('trainList'), kdDeps,   trainWalk);

  renderLog();
}

function renderLocationTabs() {
  const wrap = document.getElementById('locTabs');
  if (!wrap) return;
  wrap.innerHTML = '';
  for (const loc of state.cfg.locations) {
    const dir = directionForCity(loc.city);
    const arrow = dir === 'toLubin' ? '→ Lubin' : '→ Gorzelin';
    const btn = document.createElement('button');
    btn.className = 'loc-btn' + (loc.id === state.cfg.currentLocationId ? ' active' : '');
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', loc.id === state.cfg.currentLocationId ? 'true' : 'false');
    btn.innerHTML = `<span class="loc-name">${loc.name}</span><span class="loc-dir">${arrow}</span>`;
    btn.addEventListener('click', () => {
      state.cfg.currentLocationId = loc.id;
      saveConfig();
      renderAll();
    });
    wrap.appendChild(btn);
  }
}

// Build rozkladzik.pl URL for bus 105 at current direction.
// rozkladzik.pl `dt` is 0=Mon..6=Sun; JS Date.getDay() is 0=Sun..6=Sat.
function updateBusLiveLink(now, dir) {
  const link = document.getElementById('busLive');
  const cfg = state.bus && state.bus.live_search;
  if (!link || !cfg || !cfg[dir]) { if (link) link.hidden = true; return; }
  const d = cfg[dir];
  const dt = (now.getDay() + 6) % 7;
  link.href = `${cfg.base}?l=105&d=${d.d}&b=${d.b}&dt=${dt}`;
  link.title = d.stop;
  link.hidden = false;
}

// Build KD search URL for current direction + now.
function updateKdLiveLink(now, dir) {
  const link = document.getElementById('kdLive');
  const cfg = state.kd && state.kd.live_search;
  if (!link || !cfg || !cfg.stations) { if (link) link.hidden = true; return; }
  const from = dir === 'toLubin' ? cfg.stations.gorzelin : cfg.stations.lubin;
  const to   = dir === 'toLubin' ? cfg.stations.lubin    : cfg.stations.gorzelin;
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const yyyy = now.getFullYear();
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  const path = `${encodeURIComponent(from.name)}/${encodeURIComponent(to.name)}/s|${from.id}/s|${to.id}/${dd}.${mm}.${yyyy}/${hh}:${mi}/0`;
  link.href = cfg.base + path;
  link.hidden = false;
}

function renderLog() {
  const card = document.getElementById('logCard');
  if (!state.cfg.showLog) { card.hidden = true; return; }
  card.hidden = false;
  const list = document.getElementById('logList');
  list.innerHTML = '';
  if (!state.log.length) {
    const li = document.createElement('li');
    li.textContent = 'Brak pomiarów. Użyj „Wychodzę" i potem „Jestem na miejscu".';
    list.appendChild(li);
    return;
  }
  for (const e of state.log.slice(-10).reverse()) {
    const li = document.createElement('li');
    const date = new Date(e.arrivedAt);
    const place = e.place === 'bus' ? '🚌 przyst.' : '🚆 stacja';
    const fromName = e.locationName ? ` ${e.locationName}` : '';
    const delta = e.actualMin - (e.expectedMin ?? e.actualMin);
    const deltaStr = delta === 0 ? '±0' : (delta > 0 ? `+${delta}` : `${delta}`);
    const deltaClass = delta > 1 ? 'delta-bad' : (delta < -1 ? 'delta-good' : '');
    li.innerHTML =
      `<span>${date.toLocaleDateString('pl-PL', { day: '2-digit', month: '2-digit' })}` +
      ` ${date.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })}${fromName} ${place}</span>` +
      `<span>${e.actualMin} min (<span class="${deltaClass}">${deltaStr}</span>)</span>`;
    list.appendChild(li);
  }
}

// === Settings dialog: location list + global settings ===
function openSettings() {
  const d = document.getElementById('settingsDialog');
  renderLocationEditors();
  document.getElementById('cfgMargin').value = state.cfg.margin;
  document.getElementById('cfgBusStopGorzelin').value = state.cfg.busStopGorzelin;
  document.getElementById('cfgBusStopLubin').value = state.cfg.busStopLubin;
  document.getElementById('cfgTrainStation').value = state.cfg.trainStation;
  document.getElementById('cfgTrainTarget').value = state.cfg.trainTarget;
  document.getElementById('cfgShowLog').checked = state.cfg.showLog;

  const info = [];
  if (state.bus) info.push(`Bus 105: ${state.bus.valid_from || '—'}`);
  if (state.kd)  info.push(`KD: ${state.kd.valid_from || '—'}`);
  info.push(`pomiarów: ${state.log.length}`);
  document.getElementById('dataInfo').textContent = info.join(' · ');
  document.getElementById('appInfo').textContent = `Wersja: ${APP_VERSION}`;

  if (typeof d.showModal === 'function') d.showModal();
  else d.setAttribute('open', '');
}

function renderLocationEditors() {
  const wrap = document.getElementById('cfgLocations');
  wrap.innerHTML = '';
  state.cfg.locations.forEach((loc, idx) => wrap.appendChild(makeLocationEditor(loc, idx)));
}

function makeLocationEditor(loc, idx) {
  const tpl = document.getElementById('locEditorTpl');
  const el = tpl.content.firstElementChild.cloneNode(true);
  el.querySelector('.loc-edit-title').textContent = `Lokalizacja ${idx + 1}`;
  const q = sel => el.querySelector(sel);
  q('.loc-name-in').value    = loc.name || '';
  q('.loc-city-in').value    = loc.city || 'Gorzelin';
  q('.loc-addr-in').value    = loc.address || '';
  q('.loc-bus-in').value     = loc.walk?.bus   ?? '';
  q('.loc-train-in').value   = loc.walk?.train ?? '';
  // Capture current GPS into this editor row (saved on form submit)
  const coordsLabel = el.querySelector('.loc-coords-label');
  function renderCoordsLabel() {
    const lat = el.dataset.lat, lng = el.dataset.lng;
    coordsLabel.textContent = (lat && lng)
      ? `📍 ${parseFloat(lat).toFixed(5)}, ${parseFloat(lng).toFixed(5)}`
      : 'brak pozycji';
  }
  if (loc.coords) {
    el.dataset.lat = loc.coords.lat;
    el.dataset.lng = loc.coords.lng;
  }
  renderCoordsLabel();
  q('.loc-capture-btn').addEventListener('click', async () => {
    q('.loc-capture-btn').disabled = true;
    try {
      const pos = await getPosition();
      el.dataset.lat = pos.lat;
      el.dataset.lng = pos.lng;
      renderCoordsLabel();
      showToast(`Pozycja zapisana (±${Math.round(pos.accuracy)} m)`, 'ok');
    } catch (e) {
      showToast('Nie udało się pobrać GPS: ' + (e.message || e.code), 'bad');
    } finally {
      q('.loc-capture-btn').disabled = false;
    }
  });
  q('.loc-del-btn').addEventListener('click', () => {
    if (state.cfg.locations.length <= 1) { alert('Musi zostać przynajmniej jedna lokalizacja.'); return; }
    if (!confirm(`Usunąć „${loc.name}"?`)) return;
    state.cfg.locations.splice(idx, 1);
    if (!state.cfg.locations.find(l => l.id === state.cfg.currentLocationId)) {
      state.cfg.currentLocationId = state.cfg.locations[0].id;
    }
    renderLocationEditors();
  });
  return el;
}

function readLocationEditors() {
  const els = document.querySelectorAll('#cfgLocations .loc-edit');
  const out = [];
  els.forEach((el, idx) => {
    const q = sel => el.querySelector(sel);
    const existing = state.cfg.locations[idx];
    const busStr   = q('.loc-bus-in').value.trim();
    const trainStr = q('.loc-train-in').value.trim();
    const lat = el.dataset.lat, lng = el.dataset.lng;
    out.push({
      id: existing?.id || ('loc' + Date.now() + idx),
      name: q('.loc-name-in').value.trim() || `Lokalizacja ${idx + 1}`,
      city: q('.loc-city-in').value,
      address: q('.loc-addr-in').value.trim(),
      walk: {
        bus:   busStr   === '' ? null : parseInt(busStr,   10),
        train: trainStr === '' ? null : parseInt(trainStr, 10),
      },
      coords: (lat && lng) ? { lat: parseFloat(lat), lng: parseFloat(lng) } : null,
    });
  });
  return out;
}

function setupSettings() {
  document.getElementById('settingsBtn').addEventListener('click', openSettings);

  document.getElementById('addLocationBtn').addEventListener('click', (e) => {
    e.preventDefault();
    state.cfg.locations.push({
      id: 'loc' + Date.now(),
      name: 'Nowa', city: 'Lubin', address: '',
      walk: { bus: null, train: null },
    });
    renderLocationEditors();
  });

  document.getElementById('settingsForm').addEventListener('submit', (e) => {
    const btn = e.submitter;
    if (!btn || btn.value !== 'save') return;
    state.cfg.locations = readLocationEditors();
    if (!state.cfg.locations.find(l => l.id === state.cfg.currentLocationId)) {
      state.cfg.currentLocationId = state.cfg.locations[0]?.id;
    }
    state.cfg.margin = parseInt(document.getElementById('cfgMargin').value, 10) || 0;
    state.cfg.busStopGorzelin = document.getElementById('cfgBusStopGorzelin').value.trim();
    state.cfg.busStopLubin = document.getElementById('cfgBusStopLubin').value.trim();
    state.cfg.trainStation = document.getElementById('cfgTrainStation').value.trim();
    state.cfg.trainTarget = document.getElementById('cfgTrainTarget').value.trim();
    state.cfg.showLog = document.getElementById('cfgShowLog').checked;
    saveConfig();
    renderAll();
  });

  document.getElementById('resetBtn').addEventListener('click', () => {
    if (!confirm('Skasować log pomiarów?')) return;
    state.log = [];
    state.pendingDeparture = null;
    saveLog();
    savePending();
    renderAll();
  });

  document.getElementById('forceRefreshBtn').addEventListener('click', async (e) => {
    e.preventDefault();
    if (!confirm('Wywali wszystkie cache i przeładuje apkę. Config i log zostają. OK?')) return;
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const r of regs) await r.unregister();
      const keys = await caches.keys();
      for (const k of keys) await caches.delete(k);
    } catch {}
    location.reload();
  });
}

// === "Tu jestem" — get GPS, then either auto-pick nearest saved or prompt to save ===
function setupHereBtn() {
  const btn = document.getElementById('hereBtn');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const origText = btn.textContent;
    btn.textContent = '…';
    try {
      const pos = await getPosition();
      const withCoords = state.cfg.locations.filter(l => l.coords);

      // No coords saved anywhere → ask which location to save current GPS to.
      if (!withCoords.length) {
        openHereDialog(pos, { reason: 'first' });
        return;
      }

      const near = nearestLocation(pos);

      // Far from every saved location → offer to update nearest or create new.
      if (!near || near.distance > 2000) {
        openHereDialog(pos, { reason: 'far', near });
        return;
      }

      // Normal: switch to nearest.
      state.cfg.currentLocationId = near.loc.id;
      saveConfig();
      renderAll();
      const dist = formatDistance(near.distance);
      const kind = near.distance < 500 ? 'ok' : 'info';
      showToast(`Wybrano: ${near.loc.name} (${dist})`, kind);
    } catch (e) {
      showToast('GPS nie odpowiada: ' + (e.message || e.code), 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  });

  setupHereDialog();
}

function formatDistance(m) {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
}

function openHereDialog(pos, opts = {}) {
  const dialog = document.getElementById('hereDialog');
  dialog._pos = pos;
  document.getElementById('hereCoords').textContent =
    `📍 ${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)} (±${Math.round(pos.accuracy)} m)`;

  const intro = document.getElementById('hereIntro');
  if (opts.reason === 'far' && opts.near) {
    intro.textContent = `Jesteś ${formatDistance(opts.near.distance)} od „${opts.near.loc.name}". Zaktualizować jego pozycję czy zapisać jako nowa lokalizacja?`;
  } else {
    intro.textContent = 'Zapisać tę pozycję dla której lokalizacji?';
  }

  const menu = document.getElementById('hereLocs');
  menu.innerHTML = '';
  for (const loc of state.cfg.locations) {
    const b = document.createElement('button');
    b.type = 'submit';
    b.value = 'save:' + loc.id;
    b.className = 'primary';
    b.textContent = (loc.coords ? '↻ Aktualizuj ' : '📍 Zapisz dla ') + loc.name + ` (${loc.city})`;
    menu.appendChild(b);
  }
  const newBtn = document.createElement('button');
  newBtn.type = 'submit';
  newBtn.value = 'new';
  newBtn.className = 'ghost';
  newBtn.textContent = '+ Zapisz jako nowa lokalizacja';
  menu.appendChild(newBtn);

  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function setupHereDialog() {
  document.getElementById('hereForm').addEventListener('submit', (e) => {
    const dialog = document.getElementById('hereDialog');
    const val = e.submitter && e.submitter.value;
    const pos = dialog._pos;
    if (!val || val === 'cancel' || !pos) return;
    if (val.startsWith('save:')) {
      const id = val.slice('save:'.length);
      const loc = state.cfg.locations.find(l => l.id === id);
      if (!loc) return;
      loc.coords = { lat: pos.lat, lng: pos.lng };
      state.cfg.currentLocationId = loc.id;
      saveConfig();
      renderAll();
      showToast(`Pozycja zapisana dla „${loc.name}".`, 'ok');
      return;
    }
    if (val === 'new') {
      const name = prompt('Nazwa nowej lokalizacji:', 'Nowa');
      if (!name) return;
      const city = confirm('Czy ta lokalizacja jest w Gorzelinie?\n[OK] Gorzelin (→ Lubin)\n[Anuluj] Lubin (→ Gorzelin)') ? 'Gorzelin' : 'Lubin';
      const loc = {
        id: 'loc' + Date.now(),
        name, city, address: '',
        walk: { bus: null, train: null },
        coords: { lat: pos.lat, lng: pos.lng },
      };
      state.cfg.locations.push(loc);
      state.cfg.currentLocationId = loc.id;
      saveConfig();
      renderAll();
      showToast(`Dodano „${name}". Uzupełnij czasy dojścia w ustawieniach.`, 'ok', 5000);
    }
  });
}

// === Arrived / leaving logic ===
function setupArrived() {
  const dialog = document.getElementById('arrivedDialog');
  const btn = document.getElementById('arrivedBtn');

  function refreshArrivedBtn() {
    if (state.pendingDeparture) {
      const left = new Date(state.pendingDeparture.leftAt);
      btn.textContent = `Jestem ✓ (idę ${Math.round((Date.now() - left) / 60000)} min)`;
    } else {
      btn.textContent = 'Wychodzę 🚶';
    }
  }
  refreshArrivedBtn();
  setInterval(refreshArrivedBtn, 30000);

  btn.addEventListener('click', () => {
    if (!state.pendingDeparture) {
      state.pendingDeparture = { leftAt: Date.now(), locationId: state.cfg.currentLocationId };
      savePending();
      refreshArrivedBtn();
      return;
    }
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  });

  document.getElementById('arrivedForm').addEventListener('submit', (e) => {
    const val = e.submitter && e.submitter.value;
    if (val === 'cancel' || !val) return;
    if (!state.pendingDeparture) return;
    const loc = state.cfg.locations.find(l => l.id === state.pendingDeparture.locationId) || currentLocation();
    const actualMs = Date.now() - state.pendingDeparture.leftAt;
    const actualMin = Math.max(1, Math.round(actualMs / 60000));
    const expectedMin = (val === 'bus' ? loc.walk?.bus : loc.walk?.train) ?? null;
    state.log.push({
      leftAt: state.pendingDeparture.leftAt,
      arrivedAt: Date.now(),
      place: val,
      locationId: loc.id,
      locationName: loc.name,
      expectedMin, actualMin,
    });
    state.pendingDeparture = null;
    saveLog();
    savePending();
    refreshArrivedBtn();
    suggestCalibration(val, loc);
    renderAll();
  });
}

function suggestCalibration(place, loc) {
  const relevant = state.log.filter(e => e.place === place && e.locationId === loc.id).slice(-5);
  if (relevant.length < 3) return;
  const avg = relevant.reduce((a, e) => a + e.actualMin, 0) / relevant.length;
  const expected = (place === 'bus' ? loc.walk?.bus : loc.walk?.train);
  if (expected == null) return;
  const diff = Math.round(avg - expected);
  if (Math.abs(diff) < 2) return;
  const newVal = Math.round(avg);
  const placeName = place === 'bus' ? 'przystanku' : 'stacji';
  if (confirm(`Średni czas dojścia z „${loc.name}" do ${placeName} (ostatnie ${relevant.length}): ${avg.toFixed(1)} min.\nW ustawieniach: ${expected} min.\n\nZmienić na ${newVal} min?`)) {
    if (place === 'bus') loc.walk.bus = newVal;
    else                 loc.walk.train = newVal;
    saveConfig();
  }
}

// === Service worker: register + auto-update prompt ===
function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    // 1) Force an immediate re-check of sw.js on every page load — beats
    //    Chrome's 24 h HTTP cache for the SW script.
    reg.update().catch(() => {});
    setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000);

    // 2) When a new SW is found and finishes installing (with a controller
    //    already present), it means an UPDATE is waiting. Prompt user.
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) {
          showToast('Nowa wersja apki 🔄 Kliknij by odświeżyć', 'info', 60000);
          const toast = document.getElementById('toast');
          if (toast) {
            toast.style.cursor = 'pointer';
            toast.onclick = () => { nw.postMessage('SKIP_WAITING'); };
          }
        }
      });
    });

    // 3) When the new SW activates, reload once so the page picks up new shell.
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded) return;
      reloaded = true;
      location.reload();
    });
  }).catch(() => {});
}

// === Boot ===
async function boot() {
  loadConfig();
  setupSettings();
  setupArrived();
  setupHereBtn();
  try { await loadData(); }
  catch (e) {
    document.getElementById('busList').innerHTML = '<li class="empty">Błąd ładowania rozkładu</li>';
    document.getElementById('trainList').innerHTML = '<li class="empty">Błąd ładowania rozkładu</li>';
    console.error(e);
  }
  renderAll();
  setInterval(renderAll, 30000);
  registerSW();
}

document.addEventListener('DOMContentLoaded', boot);
