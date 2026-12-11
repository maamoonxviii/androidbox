'use strict';
const $ = (s) => document.querySelector(s);
const state = { serial: null, screenOn: true, apps: [], foreground: null, tab: 'remote', managing: false, status: null };

// ---------- helpers ----------
let toastTimer;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', err);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), err ? 4500 : 1800);
}
async function api(path, body, opts = {}) {
  const init = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await fetch(path, { ...init, ...opts });
  if (res.status === 401) { location.href = '/login.html'; throw new Error('Signed out'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
const fmtGB = (kb) => `${(kb / 1048576).toFixed(1)} GB`;
const fmtMB = (kb) => (kb >= 1048576 ? fmtGB(kb) : `${Math.round(kb / 1024)} MB`);
function fmtUptime(s) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}
function signalBars(rssi) {
  const lit = rssi >= -55 ? 4 : rssi >= -65 ? 3 : rssi >= -75 ? 2 : 1;
  const word = ['', 'Weak', 'Fair', 'Good', 'Strong'][lit];
  const bars = [6, 9, 12, 15].map((h, i) => `<i style="height:${h}px" class="${i < lit ? 'lit' : ''}"></i>`).join('');
  return `<span class="bars" aria-hidden="true">${bars}</span>${word}`;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- instant control channel (WebSocket), with HTTP fallback ----------
let ctl = null, ctlReady = false;
function openControl() {
  ctl = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/control`);
  ctl.onopen = () => { ctlReady = true; };
  ctl.onclose = () => { ctlReady = false; setTimeout(openControl, 1500); };
  ctl.onmessage = (e) => { try { const m = JSON.parse(e.data); if (m.t === 'error') toast(m.error, true); } catch {} };
}
function sendCtl(msg) {
  if (!ctlReady) return false;
  ctl.send(JSON.stringify(msg));
  return true;
}

// Touch and scroll ride on the browser's own video stream connection (the box ignores touch from
// connections without video). Messages are scrcpy 1.19 control messages; positions are in the
// current video size, which scrcpy requires to match exactly.
function streamTarget() {
  try {
    const win = $('#screen').contentWindow;
    const s = win.__tvboxStream;
    const c = win.document.querySelector('.video canvas.video-layer, .video video');
    const w = c && (c.width || c.videoWidth), h = c && (c.height || c.videoHeight);
    if (s && s.readyState === 1 && w && h) return { s, w, h };
  } catch {}
  return null;
}
let touchHintShown = false;
function needScreen() {
  if (!touchHintShown) { toast('Show the screen to use touch and the touchpad'); touchHintShown = true; setTimeout(() => { touchHintShown = false; }, 4000); }
}
const ACTIONS = { down: 0, up: 1, move: 2 };
const clamp01 = (v) => Math.max(0, Math.min(1, v));
// Each finger gets its own pointer id, so the scrcpy server on the box builds real multi-touch events
// (pinch, two-finger gestures), the same way scrcpy itself does.
function touch(action, x, y, id = 0) {
  const t = streamTarget();
  if (!t) return needScreen();
  // Same layout as ws-scrcpy's TouchControlMessage (29 bytes, one more than upstream scrcpy).
  const b = new DataView(new ArrayBuffer(29));
  b.setUint8(0, 2); b.setUint8(1, ACTIONS[action]);
  b.setUint32(2, 0); b.setUint32(6, id);
  b.setInt32(10, Math.round(clamp01(x) * (t.w - 1))); b.setInt32(14, Math.round(clamp01(y) * (t.h - 1)));
  b.setUint16(18, t.w); b.setUint16(20, t.h);
  b.setUint16(22, action === 'up' ? 0 : 0xffff); b.setInt32(24, 0);
  t.s.send(b.buffer);
}
function scroll(x, y, dx, dy) {
  const t = streamTarget();
  if (!t) return needScreen();
  const b = new DataView(new ArrayBuffer(21));
  b.setUint8(0, 3);
  b.setInt32(1, Math.round(clamp01(x) * (t.w - 1))); b.setInt32(5, Math.round(clamp01(y) * (t.h - 1)));
  b.setUint16(9, t.w); b.setUint16(11, t.h);
  b.setInt32(13, dx); b.setInt32(17, dy);
  t.s.send(b.buffer);
}
async function press(key, el) {
  if (el) { el.classList.add('is-pressed'); setTimeout(() => el.classList.remove('is-pressed'), 140); }
  if (navigator.vibrate) navigator.vibrate(8);
  if (sendCtl({ t: 'key', key })) return;
  try { await api('/api/key', { key }); } catch (e) { toast(e.message, true); }
}
function typeLive(text) { if (!sendCtl({ t: 'text', s: text })) api('/api/text', { text }).catch((e) => toast(e.message, true)); }

// ---------- tabs ----------
function showTab(name) {
  state.tab = name;
  document.querySelectorAll('.tab').forEach((b) => {
    if (b.dataset.tab === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  ['remote', 'apps', 'system'].forEach((t) => { $(`#tab-${t}`).hidden = t !== name; });
  $('.foot').hidden = name !== 'remote';
  try { localStorage.setItem('tvbox.tab', name); } catch {}
  // The live stream only runs while the Remote tab is visible.
  setScreen(state.screenOn && name === 'remote', false);
  if (name === 'apps') { refreshApps(); refreshRunning(); }
  if (name === 'system') refreshSystem();
}
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---------- remote keys ----------
document.addEventListener('click', (e) => {
  const k = e.target.closest('[data-key]');
  if (k) { e.preventDefault(); press(k.dataset.key, k); return; }
  const pw = e.target.closest('[data-power]');
  if (pw) { e.preventDefault(); power(pw.dataset.power); return; }
  const a = e.target.closest('[data-act]');
  if (a) { e.preventDefault(); act(a.dataset.act, a); }
});
let repeatTimer;
document.addEventListener('pointerdown', (e) => {
  const k = e.target.closest('.arc[data-key], [data-key="volup"], [data-key="voldown"]');
  if (!k) return;
  repeatTimer = setTimeout(function rep() { press(k.dataset.key, k); repeatTimer = setTimeout(rep, 120); }, 400);
});
['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => document.addEventListener(ev, () => clearTimeout(repeatTimer)));

const SHORTCUTS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'ok', Backspace: 'back', h: 'home', H: 'home', ' ': 'playpause', '+': 'volup', '=': 'volup', '-': 'voldown', m: 'mute' };
document.addEventListener('keydown', (e) => {
  if (state.tab !== 'remote' || e.target.closest('input, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest('button, a') && (e.key === 'Enter' || e.key === ' ')) return;
  const key = SHORTCUTS[e.key];
  if (!key) return;
  e.preventDefault();
  press(key, document.querySelector(`[data-key="${key}"]`));
});

// ---------- live typing: each character goes to the TV as it's typed ----------
const typeBox = $('#typeBox');
typeBox.addEventListener('beforeinput', (e) => {
  if (e.inputType === 'insertText' || e.inputType === 'insertReplacementText' || e.inputType === 'insertFromPaste') {
    const text = e.data ?? (e.dataTransfer && e.dataTransfer.getData('text')) ?? '';
    if (text) typeLive(text);
  } else if (e.inputType === 'deleteContentBackward') {
    press('del');
  } else if (e.inputType === 'insertLineBreak') {
    press('enter');
  }
});
typeBox.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); press('enter'); typeBox.value = ''; } });

// ---------- live screen ----------
function streamUrl() {
  const secure = location.protocol === 'https:';
  // WebCodecs decodes in hardware with almost no buffering, but browsers only allow it on HTTPS.
  // On the plain-HTTP IP address, TinyH264 (WebAssembly software decoder) keeps the delay low too.
  const player = secure && 'VideoDecoder' in window ? 'webcodecs' : 'tinyh264';
  const ws = `${secure ? 'wss' : 'ws'}://${location.host}/scrcpy/?action=proxy-adb&remote=${encodeURIComponent('tcp:8886')}&udid=${encodeURIComponent(state.serial)}`;
  return `/scrcpy/player.html#!action=stream&udid=${encodeURIComponent(state.serial)}&player=${player}&ws=${encodeURIComponent(ws)}&fitToScreen=false`;
}
function setScreen(on, remember = true) {
  if (remember) {
    state.screenOn = on;
    try { localStorage.setItem('tvbox.screen', on ? '1' : '0'); } catch {}
  }
  const frame = $('#screen');
  $('#tube').classList.toggle('is-off', !on);
  $('#liveSwitch').setAttribute('aria-checked', String(state.screenOn));
  if (on && state.serial) { if (!frame.getAttribute('src')) frame.src = streamUrl(); }
  else frame.removeAttribute('src');
}
// The player is same-origin: hide its own controls and scale the full-resolution picture to fit.
$('#screen').addEventListener('load', () => {
  try {
    const doc = $('#screen').contentDocument;
    const style = doc.createElement('style');
    style.textContent = `
      html, body { background: #000 !important; margin: 0; overflow: hidden; width: 100%; height: 100%; }
      .control-buttons-list, .more-box, .touch-layer { display: none !important; }
      .device-view { position: fixed !important; inset: 0 !important; display: block !important; }
      .video { position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important; }
      .video canvas, .video video { position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important; object-fit: contain !important; }`;
    doc.head.appendChild(style);
  } catch {}
});

// The live picture as a touchscreen: every finger is tracked separately (multi-touch: pinch, two-finger
// swipes, long press), positions follow the real video shape (letterbox-aware), mouse works too
// (left button = finger, right button = Back, wheel = scroll).
function screenPoint(ev) {
  const r = $('#touch').getBoundingClientRect();
  const t = streamTarget();
  const aspect = t ? t.w / t.h : 16 / 9;
  let w = r.width, h = r.height, ox = 0, oy = 0;
  if (w / h > aspect) { w = h * aspect; ox = (r.width - w) / 2; } else { h = w / aspect; oy = (r.height - h) / 2; }
  return { x: (ev.clientX - r.left - ox) / w, y: (ev.clientY - r.top - oy) / h };
}
(() => {
  const el = $('#touch');
  const fingers = new Map(); // browser pointerId -> scrcpy pointer id (0..9)
  const freeId = () => { const used = new Set(fingers.values()); for (let i = 0; i < 10; i++) if (!used.has(i)) return i; return -1; };
  // Android-style gesture navigation (the TV's own system has no navigation bar): a swipe that starts
  // at the left/right edge is Back, from the bottom edge is Home, and up-and-hold from the bottom is
  // Recent apps. These are handled here and not passed to the TV.
  const EDGE = 0.06, BOTTOM = 0.92;
  let gesture = null; // { pointerId, kind: 'side'|'bottom', x, y, t, lastMove }
  let tapStart = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try { el.setPointerCapture(e.pointerId); } catch { /* some pointers can't be captured; tracking still works */ }
    const p = screenPoint(e);
    if (!fingers.size && !gesture && (p.x < EDGE || p.x > 1 - EDGE || p.y > BOTTOM)) {
      gesture = { pointerId: e.pointerId, kind: p.y > BOTTOM ? 'bottom' : 'side', x: p.x, y: p.y, lastX: p.x, lastY: p.y, lastMove: Date.now() };
      return;
    }
    const id = freeId();
    if (id < 0) return;
    fingers.set(e.pointerId, id);
    if (fingers.size === 1) tapStart = { x: p.x, y: p.y, t: Date.now() };
    touch('down', p.x, p.y, id);
  });
  el.addEventListener('pointermove', (e) => {
    if (gesture && e.pointerId === gesture.pointerId) {
      const p = screenPoint(e);
      if (Math.hypot(p.x - gesture.lastX, p.y - gesture.lastY) > 0.01) gesture.lastMove = Date.now();
      gesture.lastX = p.x; gesture.lastY = p.y;
      return;
    }
    const id = fingers.get(e.pointerId);
    if (id === undefined) return;
    // Send every intermediate point the browser collected, so fast swipes stay smooth.
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ce of (evs.length ? evs : [e])) { const p = screenPoint(ce); touch('move', p.x, p.y, id); }
  });
  const up = (e) => {
    if (gesture && e.pointerId === gesture.pointerId) {
      const p = screenPoint(e), g = gesture;
      gesture = null;
      if (g.kind === 'side' && Math.abs(p.x - g.x) > 0.08) { press('back'); if (navigator.vibrate) navigator.vibrate(10); }
      else if (g.kind === 'bottom' && g.y - p.y > 0.12) {
        // Paused before letting go: Recent apps; a flick: Home.
        press(Date.now() - g.lastMove > 350 ? 'recents' : 'home');
        if (navigator.vibrate) navigator.vibrate(10);
      } else {
        // Too short to be a gesture: treat it as a normal tap at that spot.
        touch('down', g.x, g.y, 0); setTimeout(() => touch('up', g.x, g.y, 0), 40);
      }
      return;
    }
    const id = fingers.get(e.pointerId);
    if (id === undefined) return;
    fingers.delete(e.pointerId);
    const p = screenPoint(e);
    touch('up', p.x, p.y, id);
    // The home screen (FLauncher) ignores touch: a tap there opens the app picker instead.
    if (!fingers.size && tapStart && state.foreground === 'me.efesser.flauncher'
      && Math.hypot(p.x - tapStart.x, p.y - tapStart.y) < 0.02 && Date.now() - tapStart.t < 400) openPicker();
    if (!fingers.size) tapStart = null;
  };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  el.addEventListener('lostpointercapture', up);
  el.addEventListener('wheel', (e) => { e.preventDefault(); const p = screenPoint(e); scroll(p.x, p.y, -Math.sign(e.deltaX), -Math.sign(e.deltaY)); }, { passive: false });
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); press('back'); });
})();

// Touchpad: drives the TV's real mouse pointer (the box's remote input device is also a mouse), so the
// pointer shows on the TV and works with the live view off.
(() => {
  const pad = $('#pad');
  const pts = new Map();
  let moved = 0, start = 0, maxPts = 0, scrollAcc = 0, dragTimer = null, dragging = false;
  const accel = (d) => d * 2 * (1 + Math.min(Math.abs(d), 40) / 10); // slow = precise, fast flicks travel far
  const click = (b) => sendCtl({ t: 'btn', b, a: 'click' });
  pad.addEventListener('pointerdown', (e) => {
    if (document.pointerLockElement === pad) return;
    pad.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) {
      moved = 0; start = Date.now(); maxPts = 1; scrollAcc = 0;
      dragTimer = setTimeout(() => { // press and hold: drag (button held while moving)
        if (moved < 6 && pts.size === 1) { dragging = true; sendCtl({ t: 'btn', b: 'left', a: 'down' }); pad.classList.add('dragging'); if (navigator.vibrate) navigator.vibrate(15); }
      }, 450);
    } else { maxPts = Math.max(maxPts, pts.size); clearTimeout(dragTimer); }
  });
  pad.addEventListener('pointermove', (e) => {
    const p = pts.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved += Math.abs(dx) + Math.abs(dy);
    if (pts.size >= 2) { // two fingers: scroll
      scrollAcc += dy;
      if (Math.abs(scrollAcc) > 24) { sendCtl({ t: 'wheel', dy: scrollAcc * 4 }); scrollAcc = 0; }
      return;
    }
    if (dx || dy) sendCtl({ t: 'mv', dx: accel(dx), dy: accel(dy) });
  });
  const end = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    clearTimeout(dragTimer);
    if (pts.size) return;
    if (dragging) { dragging = false; pad.classList.remove('dragging'); sendCtl({ t: 'btn', b: 'left', a: 'up' }); return; }
    if (moved < 10 && Date.now() - start < 300) click(maxPts >= 2 ? 'right' : 'left'); // right click = Back
  };
  pad.addEventListener('pointerup', end);
  pad.addEventListener('pointercancel', end);
  pad.addEventListener('contextmenu', (e) => e.preventDefault());
  document.querySelector('[data-btn="left"]').addEventListener('click', () => click('left'));

  // On a computer: hand the whole mouse to the TV until Esc.
  const cap = $('#captureMouse');
  cap.addEventListener('click', () => pad.requestPointerLock());
  document.addEventListener('pointerlockchange', () => {
    const on = document.pointerLockElement === pad;
    cap.textContent = on ? 'Press Esc to stop' : 'Use my mouse';
    pad.classList.toggle('captured', on);
    $('#padHint').textContent = on ? 'Your mouse now moves the pointer on the TV. Left click clicks, right click goes back, the wheel scrolls. Press Esc to stop.'
      : 'Moves the pointer on the TV. Tap to click, two-finger tap to go back, two fingers to scroll, press and hold to drag.';
  });
  pad.addEventListener('mousemove', (e) => { if (document.pointerLockElement === pad && (e.movementX || e.movementY)) sendCtl({ t: 'mv', dx: e.movementX * 1.5, dy: e.movementY * 1.5 }); });
  pad.addEventListener('mousedown', (e) => { if (document.pointerLockElement === pad) { e.preventDefault(); sendCtl({ t: 'btn', b: e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left', a: 'down' }); } });
  pad.addEventListener('mouseup', (e) => { if (document.pointerLockElement === pad) sendCtl({ t: 'btn', b: e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left', a: 'up' }); });
  pad.addEventListener('wheel', (e) => { e.preventDefault(); sendCtl({ t: 'wheel', dy: -Math.sign(e.deltaY) * 120 }); }, { passive: false });
})();

// ---------- app picker (touch-friendly way to open apps from the home screen) ----------
async function openPicker() {
  const d = $('#picker');
  if (d.open) return;
  if (!state.apps.length) await refreshApps();
  $('#pickerApps').innerHTML = state.apps.map((a) => {
    const art = a.banner ? `<img class="banner" src="${esc(a.banner)}" alt="">`
      : a.icon ? `<img class="icon" src="${esc(a.icon)}" alt="">`
      : `<span class="mono">${esc(a.label.charAt(0))}</span>`;
    const bg = a.banner ? '' : ` style="background:${tileColor(a.pkg)}"`;
    return `<button class="app" data-pkg="${esc(a.pkg)}"><span class="art"${bg}>${art}</span><span class="name">${esc(a.label)}</span></button>`;
  }).join('');
  d.showModal();
}
$('#pickerApps').addEventListener('click', async (e) => {
  const el = e.target.closest('.app');
  if (!el) return;
  $('#picker').close();
  const app = state.apps.find((a) => a.pkg === el.dataset.pkg);
  try { await api('/api/launch', { pkg: el.dataset.pkg }); toast(`Opening ${app ? app.label : 'app'}`); setTimeout(refreshStatus, 1500); }
  catch (err) { toast(err.message, true); }
});
$('#pickerClose').addEventListener('click', () => $('#picker').close());
$('#picker').addEventListener('click', (e) => { if (e.target.id === 'picker') $('#picker').close(); });

// ---------- actions ----------
async function act(name, el) {
  if (name === 'screen-toggle') return setScreen(!state.screenOn);
  if (name === 'screen-on') return setScreen(true);
  if (name === 'apps-picker') return openPicker();
  if (name === 'fullscreen') {
    const t = $('#tube');
    if (document.fullscreenElement) return document.exitFullscreen().catch(() => {});
    if (!state.screenOn) setScreen(true);
    // Full screen is a touchscreen for the TV; on phones it also turns sideways to match the TV.
    try { await (t.requestFullscreen || t.webkitRequestFullscreen).call(t, { navigationUI: 'hide' }); } catch { return; }
    try { await screen.orientation.lock('landscape'); } catch { /* not supported on this device */ }
  }
  if (name === 'close' && state.foreground) {
    try { await api('/api/close', { pkg: state.foreground }); toast('Closed'); refreshStatus(); } catch (e) { toast(e.message, true); }
  }
  if (name === 'close-all') {
    try { const r = await api('/api/close-all', {}); toast(r.closed ? `Closed ${r.closed} app${r.closed > 1 ? 's' : ''}` : 'Nothing to close'); refreshRunning(); } catch (e) { toast(e.message, true); }
  }
  if (name === 'free-storage') {
    el.disabled = true; el.textContent = 'Freeing up space…';
    try { const r = await api('/api/free-storage', {}); toast(r.freedKb > 1024 ? `Freed ${fmtMB(r.freedKb)}` : 'Already tidy, nothing to free'); refreshSystem(); }
    catch (e) { toast(e.message, true); } finally { el.disabled = false; el.textContent = 'Free up space'; }
  }
  if (name === 'free-memory') {
    el.disabled = true; el.textContent = 'Freeing memory…';
    try {
      const r = await api('/api/free-memory', {});
      toast(r.freedKb > 10240 ? `Freed ${fmtMB(r.freedKb)}, ${fmtMB(r.availKb)} free now` : `Nothing to close, ${fmtMB(r.availKb)} free`);
      refreshSystem();
    } catch (e) { toast(e.message, true); } finally { el.disabled = false; el.textContent = 'Free memory'; }
  }
  if (name === 'logout') { await api('/api/logout', {}).catch(() => {}); location.href = '/login.html'; }
}
async function power(action) {
  if (action === 'reboot' && !confirm('Restart the TV box? It takes about a minute to come back.')) return;
  try {
    await api('/api/power', { action });
    toast({ sleep: 'Going to sleep', wake: 'Waking up', reboot: 'Restarting the box' }[action] || 'Done');
    setTimeout(refreshStatus, 1500);
  } catch (e) { toast(e.message, true); }
}

// ---------- status ----------
async function refreshStatus() {
  let s;
  try { s = await api('/api/status'); } catch { s = { online: false }; }
  state.status = s;
  $('#led').className = `led ${s.online ? (s.screenOn === false ? 'sleep' : 'on') : 'off'}`;
  if (!s.online) {
    $('#conn').textContent = 'Offline. The box is off or not on Tailscale.';
    return;
  }
  if (s.serial && state.serial !== s.serial) { state.serial = s.serial; if (state.screenOn && state.tab === 'remote') setScreen(true, false); }
  $('#model').textContent = s.model;
  document.title = `${s.model} remote`;
  const bits = [s.screenOn === false ? 'Asleep' : 'On'];
  if (s.wifi) bits.push(`${signalBars(s.wifi.rssi)}`);
  if (s.tempC != null) bits.push(`${s.tempC} °C`);
  if (s.memTotalKb) bits.push(`${fmtGB(s.memAvailKb)} memory free`);
  $('#conn').innerHTML = bits.map((b) => `<span>${b}</span>`).join('');
  $('#tubeOffText').textContent = s.screenOn === false ? 'The box is asleep' : 'Live view is off';

  state.foreground = s.foreground;
  const app = state.apps.find((a) => a.pkg === s.foreground);
  const now = $('#now');
  if (app) {
    now.hidden = false;
    now.innerHTML = `<span>On screen: <strong>${esc(app.label)}</strong></span><button class="pill small" data-act="close">Close app</button>`;
  } else now.hidden = true;
  document.querySelectorAll('.app').forEach((el) => el.classList.toggle('running', el.dataset.pkg === s.foreground));
  if (state.tab === 'system') $('#pwrState').textContent = s.screenOn === false ? 'Asleep' : 'On';
}

// ---------- apps ----------
const TILE_COLORS = ['#2F4B7C', '#5B3F7A', '#7A3F4E', '#2F6B5E', '#6B5A2F', '#3F5F7A'];
function tileColor(pkg) { let h = 0; for (const c of pkg) h = (h * 31 + c.charCodeAt(0)) >>> 0; return TILE_COLORS[h % TILE_COLORS.length]; }
async function refreshApps(force = false) {
  try { state.apps = await api(`/api/apps${force ? '?refresh' : ''}`); } catch (e) { $('#appsHint').textContent = 'Apps could not be loaded. The box may be offline.'; return; }
  const loading = state.apps.some((a) => a.loading);
  $('#appsHint').textContent = state.managing ? 'Tap Remove on an app you installed to uninstall it.'
    : loading ? 'Fetching app artwork from the box, this happens once.' : 'Tap an app to open it on the TV.';
  $('#apps').innerHTML = state.apps.map((a) => {
    const art = a.banner ? `<img class="banner" src="${esc(a.banner)}" alt="">`
      : a.icon ? `<img class="icon" src="${esc(a.icon)}" alt="">`
      : `<span class="mono">${esc(a.label.charAt(0))}</span>`;
    const bg = a.banner ? '' : ` style="background:${tileColor(a.pkg)}"`;
    const remove = state.managing && a.removable ? `<span class="remove" data-remove="${esc(a.pkg)}" role="button" tabindex="0">Remove</span>` : '';
    return `<button class="app${a.loading ? ' loading' : ''}${a.pkg === state.foreground ? ' running' : ''}${state.managing && !a.removable ? ' locked' : ''}" data-pkg="${esc(a.pkg)}">
      <span class="art"${bg}>${art}${remove}</span><span class="name">${esc(a.label)}</span></button>`;
  }).join('');
  if (loading) setTimeout(() => state.tab === 'apps' && refreshApps(), 8000);
}
$('#manageApps').addEventListener('click', (e) => {
  state.managing = !state.managing;
  e.currentTarget.setAttribute('aria-pressed', String(state.managing));
  e.currentTarget.textContent = state.managing ? 'Done' : 'Remove apps';
  refreshApps();
});
$('#apps').addEventListener('click', async (e) => {
  const rm = e.target.closest('[data-remove]');
  const el = e.target.closest('.app');
  if (!el) return;
  const app = state.apps.find((a) => a.pkg === el.dataset.pkg);
  if (rm) {
    if (!confirm(`Remove ${app ? app.label : 'this app'} from the box?`)) return;
    try { await api('/api/uninstall', { pkg: rm.dataset.remove }); toast(`Removed ${app ? app.label : 'app'}`); refreshApps(true); } catch (err) { toast(err.message, true); }
    return;
  }
  if (state.managing) return;
  try { await api('/api/launch', { pkg: el.dataset.pkg }); toast(`Opening ${app ? app.label : 'app'}`); setTimeout(refreshStatus, 1500); }
  catch (err) { toast(err.message, true); }
});
async function refreshRunning() {
  let list;
  try { list = await api('/api/running'); } catch (e) { return; }
  const s = state.status;
  if (s && s.memTotalKb) $('#memLine').textContent = `${fmtGB(s.memAvailKb)} of ${fmtGB(s.memTotalKb)} memory free`;
  const max = Math.max(...list.map((r) => r.rssKb), 1);
  $('#running').innerHTML = list.filter((r) => r.app || r.rssKb > 40000).map((r) => `
    <li>
      <span class="r-name">${esc(r.label)}</span>
      <span class="r-bar"><i style="width:${Math.max(3, (r.rssKb / max) * 100)}%"></i></span>
      <span class="r-mem">${fmtMB(r.rssKb)}</span>
      ${r.closable ? `<button class="pill small" data-close="${esc(r.pkg)}">Close</button>` : '<span class="r-keep">Kept running</span>'}
    </li>`).join('') || '<li class="empty">Nothing running besides the system.</li>';
}
$('#running').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-close]');
  if (!b) return;
  try { await api('/api/close', { pkg: b.dataset.close }); toast('Closed'); refreshRunning(); } catch (err) { toast(err.message, true); }
});

// Install APK: upload or link.
async function installFile(file) {
  const stateEl = $('#installState');
  stateEl.textContent = `Uploading and installing ${file.name}… this can take a minute on the box.`;
  try {
    const res = await fetch('/api/install-upload', { method: 'POST', headers: { 'Content-Type': 'application/vnd.android.package-archive' }, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Install failed');
    stateEl.textContent = `Installed ${file.name}.`; toast('Installed'); refreshApps(true);
  } catch (e) { stateEl.textContent = `Couldn’t install ${file.name}: ${e.message}`; toast(e.message, true); }
}
$('#apkFile').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) installFile(f); e.target.value = ''; });
const drop = $('#drop');
['dragover', 'dragenter'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove('over')));
drop.addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) installFile(f); });
$('#urlForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('#apkUrl').value.trim();
  $('#installState').textContent = 'Downloading and installing… this can take a minute on the box.';
  try { await api('/api/install-url', { url }); $('#installState').textContent = 'Installed.'; $('#apkUrl').value = ''; toast('Installed'); refreshApps(true); }
  catch (err) { $('#installState').textContent = `Couldn’t install: ${err.message}`; toast(err.message, true); }
});

// ---------- system ----------
function facts(rows) { return rows.filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join(''); }
function bar(label, usedKb, totalKb) {
  const pct = totalKb ? Math.round((usedKb / totalKb) * 100) : 0;
  return `<div class="meter"><div class="m-top"><span>${esc(label)}</span><span>${fmtGB(totalKb - usedKb)} free of ${fmtGB(totalKb)}</span></div><span class="m-bar"><i style="width:${pct}%"></i></span></div>`;
}
async function refreshSystem() {
  await refreshStatus();
  refreshDisplay();
  const s = state.status || {};
  $('#pwrState').textContent = !s.online ? 'Offline' : s.screenOn === false ? 'Asleep' : 'On';
  let d;
  try { d = await api('/api/system'); } catch (e) { $('#device').innerHTML = `<p class="hint">${esc(e.message)}</p>`; return; }
  $('#storage').innerHTML = bar('Apps and data', s.diskUsedKb || 0, s.diskTotalKb || 0) + bar('System', d.systemUsedKb, d.systemTotalKb)
    + (s.memTotalKb ? bar('Memory', s.memTotalKb - s.memAvailKb, s.memTotalKb) : '');
  const yes = (ok, good, bad) => `<span class="badge ${ok ? 'ok' : 'warn'}">${ok ? good : bad}</span>`;
  $('#security').innerHTML = facts([
    ['Firewall', yes(d.firewall, 'On, Wi-Fi blocked', 'Off')],
    ['Remote access', 'Tailscale, plus the dashboard server on the home network'],
    ['Root', d.root ? 'Available to ADB' : 'Not available'],
    ['SELinux', esc(d.selinux)],
    ['Security patch', `${esc(d.securityPatch)} <span class="hint">(old, can’t be updated)</span>`],
  ]);
  $('#network').innerHTML = facts([
    ['Wi-Fi', s.wifi ? `${esc(s.wifi.ssid)}, ${signalBars(s.wifi.rssi)}, ${s.wifi.linkMbps} Mbit/s` : 'Not connected'],
    ...d.ips.map(({ iface, ip }) => [iface.startsWith('tun') ? 'Tailscale address' : iface.startsWith('wlan') ? 'Wi-Fi address' : iface.startsWith('eth') ? 'Ethernet address' : iface, esc(ip)]),
    ['Dashboard link', esc(d.adb)],
    ['Instant input', s.fastInput ? 'Connected' : 'Reconnecting, presses may lag'],
  ]);
  $('#device').innerHTML = facts([
    ['Model', esc(d.model)],
    ['Android', `${esc(d.androidReal)} <span class="hint">(claims ${esc(d.androidClaimed)})</span>`],
    ['Chip', esc(d.chip)],
    ['Kernel', esc(d.kernel)],
    ['Build', esc(`${d.build}, ${d.buildId}`)],
    ['Apps', `${d.userApps} installed by you, ${d.packages} total`],
    ['Running for', fmtUptime(s.uptimeSec || 0)],
  ]);
}

// ---------- screen / CRT ----------
let disp = null;
function setSeg(sel, val, key) {
  document.querySelectorAll(`${sel} button`).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset[key] === val)));
}
const currentShape = () => (document.querySelector('#scrShape [aria-pressed="true"]') || {}).dataset?.shape || 'fill';
// "Keep shape" letterboxes a 16:9 picture on a 4:3 tube: same width, 3/4 of the height.
const marginsFor = (size, shape) => ({ h: size, v: shape === 'bars' ? Math.round(size * 0.75) : size });
async function refreshDisplay() {
  try { disp = await api('/api/display'); } catch (e) { $('#scrMode').innerHTML = `<option>${esc(e.message)}</option>`; return; }
  $('#scrMode').innerHTML = disp.supported.map((m) => `<option value="${m.id}"${m.id === disp.mode ? ' selected' : ''}>${esc(m.label)}</option>`).join('');
  $('#scrSize').value = disp.margin.h;
  $('#scrSizeOut').textContent = `${disp.margin.h}%`;
  $('#scrHeight').value = disp.margin.v;
  $('#scrHeightOut').textContent = `${disp.margin.v}%`;
  setSeg('#scrShape', disp.margin.v < disp.margin.h * 0.85 ? 'bars' : 'fill', 'shape');
  setSeg('#scrUi', disp.ui, 'ui');
  showEdges();
  refreshWarp();
  loadPresets();
}
// ---- picture placement ----
// The picture is a rectangle inside the box's full output, kept as the gap on each side (fraction of the
// full width/height). The hardware size (1% steps, centred) gets as close as it can from the outside;
// Android's per-edge trim (1 unit = 2 px of the 1024x576 interface, measured) does the rest.
let rect = { l: 0, t: 0, r: 0, b: 0 };
const UNIT_X = 2 / 1024, UNIT_Y = 2 / 576, EDGE_MAX = 200, MIN_SIZE = 0.4;
function rectFromDisplay(d) {
  const sh = d.margin.h / 100, sv = d.margin.v / 100, e = d.edges || { l: 0, t: 0, r: 0, b: 0 };
  return {
    l: (1 - sh) / 2 + e.l * UNIT_X * sh, r: (1 - sh) / 2 + e.r * UNIT_X * sh,
    t: (1 - sv) / 2 + e.t * UNIT_Y * sv, b: (1 - sv) / 2 + e.b * UNIT_Y * sv,
  };
}
function displayFromRect(q) {
  const axis = (g1, g2, unit) => {
    const pct = Math.max(50, Math.min(100, Math.ceil(100 * (1 - 2 * Math.min(g1, g2)) - 1e-6)));
    const base = (100 - pct) / 200, sc = pct / 100;
    const u = (g) => Math.max(0, Math.min(EDGE_MAX, Math.round((g - base) / sc / unit)));
    return [pct, u(g1), u(g2)];
  };
  const [h, l, r] = axis(q.l, q.r, UNIT_X), [v, t, b] = axis(q.t, q.b, UNIT_Y);
  return { h, v, edges: { l, t, r, b } };
}
function fitRect(q) {
  const c = { ...q };
  for (const k of ['l', 't', 'r', 'b']) c[k] = Math.max(0, Math.min(0.5, c[k]));
  if (1 - c.l - c.r < MIN_SIZE) { const x = (1 - MIN_SIZE - c.l - c.r) / 2; c.l += x; c.r += x; }
  if (1 - c.t - c.b < MIN_SIZE) { const x = (1 - MIN_SIZE - c.t - c.b) / 2; c.t += x; c.b += x; }
  return c;
}
function drawFrame() {
  const pic = $('#pic');
  pic.style.left = `${rect.l * 100}%`; pic.style.right = `${rect.r * 100}%`;
  pic.style.top = `${rect.t * 100}%`; pic.style.bottom = `${rect.b * 100}%`;
  document.querySelectorAll('#edges .edge').forEach((row) => { row.querySelector('output').textContent = `${(rect[row.dataset.edge] * 100).toFixed(1)}%`; });
}
function showEdges() { if (disp) rect = rectFromDisplay(disp); drawFrame(); }
// One request at a time, always finishing on the latest position, so dragging stays smooth.
let placeBusy = false, placeAgain = false;
async function sendPlacement() {
  if (placeBusy) { placeAgain = true; return; }
  placeBusy = true;
  try {
    const want = displayFromRect(rect);
    disp = await api('/api/display', want);
    $('#scrSize').value = disp.margin.h; $('#scrSizeOut').textContent = `${disp.margin.h}%`;
    $('#scrHeight').value = disp.margin.v; $('#scrHeightOut').textContent = `${disp.margin.v}%`;
  } catch (e) { toast(e.message, true); }
  placeBusy = false;
  if (placeAgain) { placeAgain = false; sendPlacement(); }
}
function place(q) { rect = fitRect(q); drawFrame(); sendPlacement(); }
// Moves a handle: corners move two edges, edge bars one, "move" shifts the whole picture.
function nudge(h, dx, dy, start = rect) {
  const s = start, n = { ...s };
  if (h === 'move') {
    const mx = Math.max(-s.l, Math.min(s.r, dx)), my = Math.max(-s.t, Math.min(s.b, dy));
    n.l = s.l + mx; n.r = s.r - mx; n.t = s.t + my; n.b = s.b - my;
  } else {
    if (h.includes('l')) n.l = s.l + dx;
    if (h.includes('r')) n.r = s.r - dx;
    if (h.includes('t')) n.t = s.t + dy;
    if (h.includes('b')) n.b = s.b - dy;
  }
  return n;
}
(() => {
  const frame = $('#frame');
  let drag = null, selected = 'move';
  const select = (h) => {
    selected = h;
    frame.querySelectorAll('[data-h]').forEach((el) => el.classList.toggle('sel', el.dataset.h === h));
  };
  frame.addEventListener('pointerdown', (e) => {
    const h = e.target.closest('[data-h]'); if (!h) return;
    e.preventDefault();
    frame.setPointerCapture(e.pointerId);
    select(h.dataset.h); frame.focus();
    drag = { h: h.dataset.h, x: e.clientX, y: e.clientY, start: { ...rect } };
  });
  frame.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const r = frame.getBoundingClientRect();
    place(nudge(drag.h, (e.clientX - drag.x) / r.width, (e.clientY - drag.y) / r.height, drag.start));
  });
  const end = () => { drag = null; };
  frame.addEventListener('pointerup', end); frame.addEventListener('pointercancel', end);
  // Arrow keys move the selected handle one step (Shift: five).
  frame.addEventListener('keydown', (e) => {
    const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!k) return;
    e.preventDefault();
    const m = e.shiftKey ? 5 : 1;
    place(nudge(selected, k[0] * m * UNIT_X, k[1] * m * UNIT_Y));
  });
  select('move');
})();
// Per-edge In/Out: one step (about 0.2%) per press.
$('#edges').addEventListener('click', (e) => {
  const b = e.target.closest('[data-by]'); if (!b) return;
  const k = b.closest('.edge').dataset.edge;
  place({ ...rect, [k]: rect[k] + +b.dataset.by * (k === 'l' || k === 'r' ? UNIT_X : UNIT_Y) });
});
// Move the whole picture, or grow/shrink it around its centre.
$('#placePad').addEventListener('click', (e) => {
  const b = e.target.closest('[data-move],[data-grow]'); if (!b) return;
  if (b.dataset.move) {
    const [dx, dy] = b.dataset.move.split(',').map(Number);
    return place(nudge('move', dx * 2 * UNIT_X, dy * 2 * UNIT_Y));
  }
  const g = +b.dataset.grow * 2;
  place({ l: rect.l - g * UNIT_X, r: rect.r - g * UNIT_X, t: rect.t - g * UNIT_Y, b: rect.b - g * UNIT_Y });
});
$('#edgesReset').addEventListener('click', () => place({ l: 0, t: 0, r: 0, b: 0 }));
// ---- bend the picture (CRT warp): four free corners plus a curve on each edge ----
// Corners are TL, TR, BR, BL as fractions of the TV output; bow is top, right, bottom, left (+ = outward).
// The maths matches box/crtwarp so the outline here is what the TV shows.
let warp = { on: false, corners: [0, 0, 1, 0, 1, 1, 0, 1], bow: [0, 0, 0, 0], round: 0 };
let wSel = 'move';
const W_NAMES = { move: 'whole picture', c0: 'top-left corner', c1: 'top-right corner', c2: 'bottom-right corner', c3: 'bottom-left corner',
  b0: 'top edge curve', b1: 'right edge curve', b2: 'bottom edge curve', b3: 'left edge curve' };
function homography(c) {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = c;
  const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2, sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
  let g = 0, h = 0;
  if (Math.abs(sx) > 1e-9 || Math.abs(sy) > 1e-9) { const den = dx1 * dy2 - dx2 * dy1; g = (sx * dy2 - dx2 * sy) / den; h = (dx1 * sy - sx * dy1) / den; }
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h, 1];
}
// Same as roundCorners() in box/crtwarp: squeezes the corners onto a rounded outline (r = fraction of height).
function roundUV(u, v, r) {
  const a = 2 * u - 1, b = 2 * v - 1, m = Math.max(Math.abs(a), Math.abs(b));
  if (m < 1e-6) return [u, v];
  const rx = Math.min(1, 2 * r * 9 / 16), ry = Math.min(1, 2 * r), dx = a / m, dy = b / m;
  if (Math.abs(dx) <= 1 - rx || Math.abs(dy) <= 1 - ry) return [u, v];
  const cx = Math.sign(dx) * (1 - rx), cy = Math.sign(dy) * (1 - ry);
  const A = dx * dx / (rx * rx) + dy * dy / (ry * ry), B = -2 * (dx * cx / (rx * rx) + dy * cy / (ry * ry));
  const C = cx * cx / (rx * rx) + cy * cy / (ry * ry) - 1;
  const k = Math.min(1, (-B + Math.sqrt(Math.max(0, B * B - 4 * A * C))) / (2 * A));
  const f = 1 - (1 - k) * m ** 4;
  return [(a * f + 1) / 2, (b * f + 1) / 2];
}
function warpPt(u, v, H, b) {
  if (warp.round > 0) [u, v] = roundUV(u, v, warp.round);
  const w = H[6] * u + H[7] * v + H[8];
  let x = (H[0] * u + H[1] * v + H[2]) / w, y = (H[3] * u + H[4] * v + H[5]) / w;
  const fu = 4 * u * (1 - u), fv = 4 * v * (1 - v);
  y += -b[0] * fu * (1 - v); x += b[1] * fv * u; y += b[2] * fu * v; x += -b[3] * fv * (1 - u);
  return [x, y];
}
function drawWarp() {
  const H = homography(warp.corners), b = warp.bow, N = 96;
  const line = (f) => { let d = ''; for (let i = 0; i <= N; i++) { const [x, y] = f(i / N); d += `${i ? 'L' : 'M'}${x.toFixed(4)},${y.toFixed(4)}`; } return d; };
  $('#wshape').setAttribute('d', line((t) => warpPt(t, 0, H, b)) + line((t) => warpPt(1, t, H, b)).replace('M', 'L') +
    line((t) => warpPt(1 - t, 1, H, b)).replace('M', 'L') + line((t) => warpPt(0, 1 - t, H, b)).replace('M', 'L') + 'Z');
  let g = '';
  for (let k = 1; k < 4; k++) g += line((t) => warpPt(k / 4, t, H, b));
  for (let k = 1; k < 3; k++) g += line((t) => warpPt(t, k / 3, H, b));
  $('#wgrid').setAttribute('d', g);
  const put = (key, [x, y]) => { const el = document.querySelector(`#wout [data-w="${key}"]`); el.style.left = `${x * 100}%`; el.style.top = `${y * 100}%`; };
  // Corner handles sit on the visible (possibly rounded) corner; dragging moves it by the same amount.
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], i) => put(`c${i}`, warpPt(u, v, H, b)));
  put('b0', warpPt(0.5, 0, H, b)); put('b1', warpPt(1, 0.5, H, b)); put('b2', warpPt(0.5, 1, H, b)); put('b3', warpPt(0, 0.5, H, b));
  put('move', warpPt(0.5, 0.5, H, b));
  document.querySelectorAll('#wout [data-w]').forEach((el) => el.classList.toggle('sel', el.dataset.w === wSel));
  $('#wSelName').textContent = W_NAMES[wSel];
  $('#wRound').value = warp.round * 100;
  $('#wRoundOut').textContent = `${+(warp.round * 100).toFixed(1)}%`;
  $('#warpState').textContent = warp.on ? `On${warp.fps ? `, ${Math.round(warp.fps)} fps` : ''}` : 'Off';
  $('#wframe').classList.toggle('off', !warp.on);
  document.querySelector('section[aria-labelledby="scrTitle"]').classList.toggle('warping', warp.on);
}
// Undo/redo: one step per drag, nudge or button press.
let wHist = [], wFuture = [];
const wShape = () => ({ corners: [...warp.corners], bow: [...warp.bow], round: warp.round });
function updUndo() { $('#wUndo').disabled = !wHist.length; $('#wRedo').disabled = !wFuture.length; }
function snap() { wHist.push(wShape()); if (wHist.length > 200) wHist.shift(); wFuture = []; updUndo(); }
function undoRedo(from, to) {
  if (!from.length) return;
  to.push(wShape());
  const s = from.pop(); warp.corners = s.corners; warp.bow = s.bow; warp.round = s.round || 0;
  updUndo(); sendWarp();
}
let warpBusy = false, warpAgain = false;
async function sendWarp() {
  drawWarp();
  if (warpBusy) { warpAgain = true; return; }
  warpBusy = true;
  try { await api('/api/warp/config', { corners: warp.corners, bow: warp.bow, round: warp.round }); } catch (e) { toast(e.message, true); }
  warpBusy = false;
  if (warpAgain) { warpAgain = false; sendWarp(); }
}
const clampC = (v) => Math.max(-0.25, Math.min(1.25, v));
const clampB = (v) => Math.max(-0.2, Math.min(0.2, v));
// Moves the selected handle by (dx, dy) output fractions from a starting shape.
function moveHandle(key, dx, dy, start) {
  const c = [...start.corners], b = [...start.bow];
  if (key === 'move') for (let i = 0; i < 4; i++) { c[i * 2] = clampC(c[i * 2] + dx); c[i * 2 + 1] = clampC(c[i * 2 + 1] + dy); }
  else if (key[0] === 'c') { const i = +key[1]; c[i * 2] = clampC(c[i * 2] + dx); c[i * 2 + 1] = clampC(c[i * 2 + 1] + dy); }
  else { const i = +key[1]; b[i] = clampB(b[i] + [-dy, dx, dy, -dx][i]); }
  warp.corners = c; warp.bow = b;
}
// Rotate (degrees) or scale (factor) around the centre, in real TV proportions (16:9).
function transformAll(deg, scale) {
  const c = warp.corners, cx = (c[0] + c[2] + c[4] + c[6]) / 4, cy = (c[1] + c[3] + c[5] + c[7]) / 4;
  const a = deg * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a);
  const n = [];
  for (let i = 0; i < 4; i++) {
    const x = (c[i * 2] - cx) * 16, y = (c[i * 2 + 1] - cy) * 9;
    n.push(clampC(cx + (x * cos - y * sin) * scale / 16), clampC(cy + (x * sin + y * cos) * scale / 9));
  }
  warp.corners = n;
}
(() => {
  const out = $('#wout'), frame = $('#wframe');
  let drag = null;
  frame.addEventListener('pointerdown', (e) => {
    const h = e.target.closest('[data-w]'); if (!h) return;
    e.preventDefault();
    frame.setPointerCapture(e.pointerId);
    wSel = h.dataset.w; frame.focus();
    snap();
    drag = { x: e.clientX, y: e.clientY, start: { corners: [...warp.corners], bow: [...warp.bow] } };
    drawWarp();
  });
  frame.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const r = out.getBoundingClientRect();
    moveHandle(wSel, (e.clientX - drag.x) / r.width, (e.clientY - drag.y) / r.height, drag.start);
    sendWarp();
  });
  const end = () => { drag = null; };
  frame.addEventListener('pointerup', end); frame.addEventListener('pointercancel', end);
  frame.addEventListener('keydown', (e) => {
    const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!k) return;
    e.preventDefault();
    const m = e.shiftKey ? 5 : 1;
    snap();
    moveHandle(wSel, k[0] * m / 1024, k[1] * m / 576, warp);
    sendWarp();
  });
  $('#wPad').addEventListener('click', (e) => {
    const b = e.target.closest('[data-wn]'); if (!b) return;
    const [dx, dy] = b.dataset.wn.split(',').map(Number);
    snap(); moveHandle(wSel, dx / 1024, dy / 576, warp); sendWarp();
  });
  document.querySelectorAll('[data-wrot]').forEach((b) => b.addEventListener('click', () => { snap(); transformAll(+b.dataset.wrot * 0.1, 1); sendWarp(); }));
  document.querySelectorAll('[data-wscale]').forEach((b) => b.addEventListener('click', () => { snap(); transformAll(0, 1 + +b.dataset.wscale * 0.002); sendWarp(); }));
  $('#warpFlat').addEventListener('click', () => { snap(); warp.bow = [0, 0, 0, 0]; sendWarp(); });
  // Round corners: one undo step per slider drag or per -/+ press.
  $('#wRound').addEventListener('pointerdown', snap);
  $('#wRound').addEventListener('keydown', (e) => { if (e.key.startsWith('Arrow')) snap(); });
  $('#wRound').addEventListener('input', (e) => { warp.round = +e.target.value / 100; sendWarp(); });
  document.querySelectorAll('[data-wround]').forEach((b) => b.addEventListener('click', () => {
    snap(); warp.round = Math.max(0, Math.min(0.4, warp.round + +b.dataset.wround / 100)); sendWarp();
  }));
  $('#wUndo').addEventListener('click', () => undoRedo(wHist, wFuture));
  $('#wRedo').addEventListener('click', () => undoRedo(wFuture, wHist));
  // Ctrl+Z / Ctrl+Y (Ctrl+Shift+Z) on a keyboard, unless typing in a field.
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.target.closest('input, textarea, select')) return;
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undoRedo(wHist, wFuture); }
    else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); undoRedo(wFuture, wHist); }
  });
  $('#warpReset').addEventListener('click', () => {
    snap();
    const c = warp.corners;
    const l = Math.min(c[0], c[6]), r = Math.max(c[2], c[4]), t = Math.min(c[1], c[3]), b = Math.max(c[5], c[7]);
    warp.corners = [l, t, r, t, r, b, l, b]; warp.bow = [0, 0, 0, 0]; warp.round = 0; sendWarp();
  });
  const toggle = async (on) => {
    $('#warpState').textContent = on ? 'Starting…' : 'Stopping…';
    try { warp = { ...warp, ...(await api('/api/warp', { on })) }; toast(on ? 'Bending is on' : 'Bending is off'); }
    catch (e) { toast(e.message, true); }
    drawWarp(); refreshDisplay();
  };
  $('#warpOn').addEventListener('click', () => toggle(true));
  $('#warpOff').addEventListener('click', () => toggle(false));
})();
async function refreshWarp() {
  try { warp = { ...warp, ...(await api('/api/warp')) }; } catch {}
  drawWarp();
}

async function pattern(on) {
  try { await api('/api/test-pattern', { on, which: $('#patternWhich').value }); toast(on ? 'Test pattern on the TV' : 'Test pattern closed'); }
  catch (e) { toast(e.message, true); }
}
$('#patternOn').addEventListener('click', () => pattern(true));
$('#patternOff').addEventListener('click', () => pattern(false));
async function applyDisplay(body, msg) {
  try {
    disp = await api('/api/display', body);
    if (msg) toast(msg);
    // The screen stream keeps its old size after a display change; restart it if it's running.
    if ($('#screen').getAttribute('src')) { setScreen(false, false); setTimeout(() => setScreen(state.screenOn && state.tab === 'remote', false), 1200); }
    return true;
  } catch (e) { toast(e.message, true); return false; }
}
function confirmKeep() {
  return new Promise((resolve) => {
    const d = $('#keepRes');
    let n = 15;
    $('#keepSecs').textContent = n;
    const done = (v) => { clearInterval(t); if (d.open) d.close(); resolve(v); };
    const t = setInterval(() => { n -= 1; $('#keepSecs').textContent = n; if (n <= 0) done(false); }, 1000);
    $('#keepYes').onclick = () => done(true);
    $('#keepNo').onclick = () => done(false);
    d.oncancel = (e) => { e.preventDefault(); done(false); };
    d.showModal();
  });
}
// Resolution changes always ask; if nobody answers (no picture on the TV), they switch back.
async function changeMode(mode) {
  const prev = disp ? disp.mode : null;
  if (prev === mode) return;
  if (!(await applyDisplay({ mode }))) return refreshDisplay();
  if (prev !== null && !(await confirmKeep())) await applyDisplay({ mode: prev }, 'Switched back');
  refreshDisplay();
}
$('#scrMode').addEventListener('change', (e) => changeMode(+e.target.value));
// Width/height apply live while dragging (lightly debounced) and with -/+ for exact 1% steps. The
// values are remembered as "my CRT setup" whenever a 50 Hz mode is active.
let sizeTimer;
function applySize() {
  const h = +$('#scrSize').value, v = +$('#scrHeight').value;
  $('#scrSizeOut').textContent = `${h}%`;
  $('#scrHeightOut').textContent = `${v}%`;
  clearTimeout(sizeTimer);
  sizeTimer = setTimeout(async () => {
    try { disp = await api('/api/display', { h, v }); } catch (e) { return toast(e.message, true); }
    if (disp && [9, 4, 3, 1].includes(disp.mode)) { try { localStorage.setItem('tvbox.crtSize', JSON.stringify({ h, v })); } catch {} }
    setSeg('#scrShape', v < h * 0.85 ? 'bars' : 'fill', 'shape');
    showEdges();
  }, 200);
}
['#scrSize', '#scrHeight'].forEach((id) => $(id).addEventListener('input', applySize));
document.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => {
  const el = $(`#${b.dataset.step}`);
  el.value = Math.max(+el.min, Math.min(+el.max, +el.value + +b.dataset.by));
  applySize();
}));
$('#scrShape').addEventListener('click', (e) => {
  const b = e.target.closest('[data-shape]'); if (!b) return;
  setSeg('#scrShape', b.dataset.shape, 'shape');
  applyDisplay(marginsFor(+$('#scrSize').value, b.dataset.shape)).then(refreshDisplay);
});
$('#scrUi').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-ui]'); if (!b) return;
  setSeg('#scrUi', b.dataset.ui, 'ui');
  await applyDisplay({ ui: b.dataset.ui }, 'Interface size changed');
});
// Saved screen presets live on the server, so they're the same on every device.
const MODE_NAMES = { 1: '576i, 50 Hz', 3: '576p, 50 Hz', 4: '720p, 50 Hz', 5: '720p, 60 Hz', 9: '1080p, 50 Hz', 10: '1080p, 60 Hz' };
function presetSummary(p) {
  const bits = [MODE_NAMES[p.mode] || `mode ${p.mode}`];
  if (p.warp?.on) bits.push('bent to fit');
  else bits.push(`${p.h}% x ${p.v}%`);
  return bits.join(', ');
}
async function loadPresets() {
  let all;
  try { all = await api('/api/presets'); } catch (e) { $('#presetList').innerHTML = `<li class="hint small">${esc(e.message)}</li>`; return; }
  const names = Object.keys(all);
  $('#presetList').innerHTML = names.length ? names.map((n) => `
    <li class="preset" data-name="${esc(n)}">
      <span class="pname">${esc(n)}</span><small class="psum">${esc(presetSummary(all[n]))}</small>
      <span class="pbtns">
        <button class="pill small solid" data-pact="apply">Apply</button>
        <button class="pill small" data-pact="update" title="Replace it with the current settings">Update</button>
        <button class="pill small" data-pact="rename">Rename</button>
        <button class="pill small" data-pact="delete">Delete</button>
      </span>
    </li>`).join('') : '<li class="hint small">No presets yet. Set the screen up, then save it below.</li>';
}
$('#presetList').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-pact]'); if (!b) return;
  const name = b.closest('.preset').dataset.name, act = b.dataset.pact;
  try {
    if (act === 'apply') {
      b.disabled = true;
      disp = await api('/api/presets/apply', { name });
      toast(`${name} applied`);
      if ($('#screen').getAttribute('src')) { setScreen(false, false); setTimeout(() => setScreen(state.screenOn && state.tab === 'remote', false), 1200); }
      refreshDisplay();
    } else if (act === 'update') {
      if (!confirm(`Replace “${name}” with the current screen settings?`)) return;
      await api('/api/presets/save', { name }); toast(`${name} updated`);
    } else if (act === 'rename') {
      const to = (prompt('New name', name) || '').trim();
      if (!to || to === name) return;
      await api('/api/presets/rename', { from: name, to }); toast(`Renamed to ${to}`);
    } else if (act === 'delete') {
      if (!confirm(`Delete “${name}”? The screen itself stays as it is.`)) return;
      await api('/api/presets/delete', { name }); toast(`${name} deleted`);
    }
  } catch (err) { toast(err.message, true); }
  b.disabled = false;
  loadPresets();
});
$('#presetNew').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#presetName').value.trim(); if (!name) return;
  try {
    const all = await api('/api/presets');
    if (all[name] && !confirm(`“${name}” already exists. Replace it with the current settings?`)) return;
    await api('/api/presets/save', { name }); toast(`Saved as ${name}`); $('#presetName').value = '';
  } catch (err) { toast(err.message, true); }
  loadPresets();
});
// Restore the plain picture; the current setup is kept as the preset "Before restore".
$('#scrRestore').addEventListener('click', async (e) => {
  if (!confirm('Show the original picture (no bend, no trimming, full size)? Your current setup is saved as the preset “Before restore”.')) return;
  const b = e.currentTarget; b.disabled = true;
  try {
    disp = await api('/api/screen/restore', {});
    toast('Original picture restored. Apply “Before restore” to go back.');
    if ($('#screen').getAttribute('src')) { setScreen(false, false); setTimeout(() => setScreen(state.screenOn && state.tab === 'remote', false), 1200); }
  } catch (err) { toast(err.message, true); }
  b.disabled = false;
  refreshDisplay();
});
// Back to HD: 1080p, full picture, standard interface (asks to keep the resolution).
document.querySelectorAll('[data-preset="hd"]').forEach((b) => b.addEventListener('click', async () => {
  if (!disp) await refreshDisplay();
  const ids = disp.supported.map((m) => m.id);
  await applyDisplay({ ui: 'standard', h: 100, v: 100 });
  await refreshDisplay();
  const mode = [10, 9, 5, 4].find((m) => ids.includes(m));
  if (mode !== undefined) await changeMode(mode);
}));

// ---------- boot ----------
state.screenOn = false; // live view starts off; it streams only while switched on
try { state.screenOn = localStorage.getItem('tvbox.screen') === '1'; } catch {}
openControl();
let startTab = 'remote';
try { startTab = localStorage.getItem('tvbox.tab') || 'remote'; } catch {}
// Open the last tab right away (not after the slow app list), so a tap made while loading isn't undone.
showTab(['remote', 'apps', 'system'].includes(startTab) ? startTab : 'remote');
refreshStatus().then(() => refreshApps()).then(() => refreshStatus());
setInterval(() => { if (!document.hidden) { refreshStatus(); if (state.tab === 'apps') refreshRunning(); } }, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshStatus(); });
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/sw.js').catch(() => {});
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && screen.orientation && screen.orientation.unlock) { try { screen.orientation.unlock(); } catch {} }
});
