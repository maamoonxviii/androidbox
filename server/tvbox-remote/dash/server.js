// TV box dashboard: remote control, live screen, apps and system management for the box over ADB.
// Serves ws-scrcpy under /scrcpy/ on the same origin. Node built-ins only.
// Env: TVBOX (adb serial), PORT (8080), SCRCPY_PORT (8000), DATA (/data), DASH_PASS (required),
//      PUBLIC_ORIGINS (comma-separated, e.g. https://myserver.your-tailnet.ts.net:8445).
'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const { execFile } = require('child_process');
const { pipeline } = require('stream/promises');
const wsproto = require('./lib/wsproto');
const { EvdevInput } = require('./lib/input');
const { RootShell } = require('./lib/rootshell');
const { FastShell } = require('./lib/fastshell');
const { createAuth } = require('./lib/auth');

const TVBOX = process.env.TVBOX;
if (!TVBOX) { console.error('TVBOX (the box\'s adb address, e.g. 100.64.0.20:8888) must be set'); process.exit(1); }
const PORT = +(process.env.PORT || 8080);
const SCRCPY_PORT = +(process.env.SCRCPY_PORT || 8000);
const DATA = process.env.DATA || '/data';
const ORIGINS = (process.env.PUBLIC_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const HOSTS = new Set(ORIGINS.map((o) => new URL(o).host));
const PUBLIC = path.join(__dirname, 'public');
const ICONS = path.join(DATA, 'icons');
const UPLOADS = path.join(DATA, 'uploads');
const MAX_APK = 600 * 1024 * 1024;
// Never closed or removed from the dashboard: losing these would cut off remote access.
const PROTECTED = new Set(['com.tailscale.ipn', 'me.efesser.flauncher', 'com.android.systemui', 'com.android.inputmethod.latin', 'com.google.android.leanback.ime']);
fs.mkdirSync(ICONS, { recursive: true });
fs.mkdirSync(UPLOADS, { recursive: true });

const auth = createAuth({ password: process.env.DASH_PASS, dataDir: DATA });
const input = new EvdevInput(TVBOX);
const rootsh = new RootShell(TVBOX);
const fastsh = new FastShell(TVBOX);      // your clicks: launch, close, screen settings
const pollsh = new FastShell(TVBOX);      // background checks (status every 5 s), so clicks never wait behind them

const KEYS = {
  up: 19, down: 20, left: 21, right: 22, ok: 23, back: 4, home: 3, menu: 82, recents: 187,
  playpause: 85, rewind: 89, forward: 90, next: 87, previous: 88,
  volup: 24, voldown: 25, mute: 164, power: 26, sleep: 223, wake: 224, settings: 176,
  del: 67, enter: 66,
};

function run(cmd, args, { timeout = 15000, encoding = 'utf8', maxBuffer = 64 << 20 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, encoding, maxBuffer }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr && String(stderr).trim()) || err.message));
      resolve(stdout);
    });
  });
}
const adb = (args, opts) => run('adb', ['-s', TVBOX, ...args], opts);
const shell = (script, opts) => adb(['shell', script], opts);
// Quick queries and actions go through one open shell (several times faster than a new adb shell each
// time); if that shell misbehaves, fall back to a normal one.
const qsh = (script, opts = {}) => fastsh.run(script, { timeout: opts.timeout || 10000 }).catch(() => shell(script, opts));
const psh = (script, opts = {}) => pollsh.run(script, { timeout: opts.timeout || 10000 }).catch(() => shell(script, opts));
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const validPkg = (p) => typeof p === 'string' && /^[A-Za-z][\w]*(\.[\w]+)+$/.test(p);

// ---------- input (fast path: raw events into the remote's input device; slow fallback: `input`) ----------
async function pressKey(name, action = 'press') {
  const code = KEYS[name];
  if (!code) throw new Error('Unknown key');
  if (input.supports(name)) {
    try { await input.key(name, action); return; } catch { /* fall back below */ }
  }
  if (action !== 'up') await shell(`input keyevent ${code}`);
}
async function slowText(s) {
  await shell(`input text ${quote(s.replace(/%/g, '\\%').replace(/ /g, '%s'))}`);
}
async function typeText(text) {
  const clean = String(text).slice(0, 300).replace(/[\r\n]+/g, ' ');
  if (!clean) return;
  let rest;
  try { rest = await input.text(clean); } catch { rest = clean; }
  if (rest) await slowText(rest);
}

// ---------- status ----------
const STATUS_SCRIPT = [
  'echo model=$(getprop ro.product.model)',
  'echo sdk=$(getprop ro.build.version.sdk)',
  'echo uptime=$(cut -d" " -f1 /proc/uptime)',
  'echo memtotal=$(grep MemTotal /proc/meminfo | tr -s " " | cut -d" " -f2)',
  'echo memavail=$(grep MemAvailable /proc/meminfo | tr -s " " | cut -d" " -f2)',
  'echo disk=$(df /data | tail -1 | tr -s " " | cut -d" " -f2,3)',
  'echo temp=$(cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null)',
  'echo focus=$(dumpsys activity activities | grep -m1 mResumedActivity | sed -e "s/.* \\([^ /]*\\)\\/.*/\\1/")',
  'echo screen=$(dumpsys power | grep -m1 "Display Power: state=" | sed -e "s/.*state=//")',
].join('; ');

// Wi-Fi details change rarely: read them with `iw` (cheap, unlike `dumpsys wifi`) at most once a minute.
let wifiCache = { at: 0, value: null };
async function wifiInfo() {
  if (Date.now() - wifiCache.at < 60000) return wifiCache.value;
  const out = await psh('iw dev wlan0 link').catch(() => '');
  const ssid = (out.match(/SSID: (.*)/) || [])[1];
  const rssi = (out.match(/signal: (-?\d+)/) || [])[1];
  const rate = (out.match(/tx bitrate: ([\d.]+)/) || [])[1];
  wifiCache = { at: Date.now(), value: ssid ? { ssid: ssid.trim(), rssi: +rssi, linkMbps: Math.round(+rate || 0) } : null };
  return wifiCache.value;
}

async function getStatus() {
  try {
    const [out, wifi] = await Promise.all([psh(STATUS_SCRIPT, { timeout: 10000 }), wifiInfo()]);
    const kv = Object.fromEntries(out.split('\n').map((l) => l.trim().split(/=(.*)/s)).filter((p) => p.length > 1));
    const [disk1k, diskUsed1k] = (kv.disk || '').split(' ').map(Number);
    return {
      online: true,
      serial: TVBOX,
      model: kv.model || 'TV box',
      android: { 29: '10', 30: '11', 31: '12', 33: '13', 34: '14' }[kv.sdk] || kv.sdk,
      uptimeSec: Math.round(+kv.uptime || 0),
      memTotalKb: +kv.memtotal || 0,
      memAvailKb: +kv.memavail || 0,
      diskTotalKb: disk1k || 0,
      diskUsedKb: diskUsed1k || 0,
      tempC: kv.temp ? Math.round(+kv.temp / (+kv.temp > 1000 ? 1000 : 1)) : null,
      wifi,
      foreground: kv.focus || null,
      screenOn: kv.screen ? kv.screen === 'ON' : null,
      fastInput: !!(input.proc && input.device()),
    };
  } catch (e) {
    return { online: false, error: e.message };
  }
}

async function getSystem() {
  const script = [
    'for p in ro.product.manufacturer ro.product.model ro.build.version.release ro.build.version.sdk ro.build.version.security_patch ro.build.type ro.build.tags ro.board.platform ro.hardware ro.build.display.id; do echo "$p=$(getprop $p)"; done',
    'echo kernel=$(uname -r)',
    'echo selinux=$(getenforce)',
    'echo cpus=$(grep -c ^processor /proc/cpuinfo)',
    'echo ips=$(ip -4 -o addr show | grep -v " lo " | sed -e "s/^[0-9]*: \\([^ ]*\\) *inet \\([0-9.]*\\).*/\\1 \\2/" | tr "\\n" ",")',
    'echo system=$(df /system 2>/dev/null | tail -1 | tr -s " " | cut -d" " -f2,3)',
    'echo root=$(su 0 id -u 2>/dev/null)',
    'echo firewall=$(su 0 iptables -S tvfw 2>/dev/null | grep -c DROP)',
    'echo packages=$(pm list packages | wc -l)',
    'echo userapps=$(pm list packages -3 | wc -l)',
  ].join('; ');
  const out = await shell(script, { timeout: 20000 });
  const kv = Object.fromEntries(out.split('\n').map((l) => l.trim().split(/=(.*)/s)).filter((p) => p.length > 1));
  const [sysTotal, sysUsed] = (kv.system || '').split(' ').map(Number);
  return {
    manufacturer: kv['ro.product.manufacturer'], model: kv['ro.product.model'],
    androidReal: { 29: '10', 30: '11', 31: '12', 33: '13', 34: '14' }[kv['ro.build.version.sdk']] || kv['ro.build.version.sdk'],
    androidClaimed: kv['ro.build.version.release'], securityPatch: kv['ro.build.version.security_patch'],
    build: `${kv['ro.build.type']} / ${kv['ro.build.tags']}`, buildId: kv['ro.build.display.id'],
    chip: `${kv['ro.hardware'] || ''} (${kv['ro.board.platform'] || ''}), ${kv.cpus} cores`,
    kernel: kv.kernel, selinux: kv.selinux,
    ips: (kv.ips || '').split(',').filter(Boolean).map((s) => s.split(' ')).map(([iface, ip]) => ({ iface, ip })),
    systemTotalKb: sysTotal || 0, systemUsedKb: sysUsed || 0,
    root: kv.root === '0', firewall: +kv.firewall > 0,
    packages: +kv.packages || 0, userApps: +kv.userapps || 0,
    adb: TVBOX,
  };
}

// ---------- apps (labels + banners/icons via aapt, cached per version) ----------
let appsCache = { at: 0, list: [] };
const metaBusy = new Set();

async function listLaunchable() {
  const q = (cat) => shell(`cmd package query-activities --brief -a android.intent.action.MAIN -c ${cat}`);
  const [tv, phone, user] = await Promise.all([q('android.intent.category.LEANBACK_LAUNCHER'), q('android.intent.category.LAUNCHER'), shell('pm list packages -3')]);
  const pkgs = (s) => new Set(s.split('\n').map((l) => l.trim()).filter((l) => l.includes('/')).map((l) => l.split('/')[0]));
  const userSet = new Set(user.split('\n').map((l) => l.replace('package:', '').trim()).filter(Boolean));
  const tvSet = pkgs(tv);
  const all = new Set([...tvSet, ...pkgs(phone)]);
  ['me.efesser.flauncher', 'com.android.inputmethod.latin', 'com.anydesk.adcontrol.ad1'].forEach((p) => all.delete(p));
  return [...all].map((pkg) => ({ pkg, tv: tvSet.has(pkg), user: userSet.has(pkg) }));
}

function metaPath(pkg) { return path.join(ICONS, `${pkg}.json`); }
function readMeta(pkg) { try { return JSON.parse(fs.readFileSync(metaPath(pkg), 'utf8')); } catch { return null; } }

async function buildMeta(pkg) {
  if (metaBusy.has(pkg)) return;
  metaBusy.add(pkg);
  const tmp = path.join(ICONS, `${pkg}.apk`);
  try {
    const ver = ((await shell(`dumpsys package ${pkg} | grep -m1 versionCode`)).match(/versionCode=(\d+)/) || [])[1] || '0';
    const old = readMeta(pkg);
    if (old && old.ver === ver) return;
    const apkPath = (await shell(`pm path ${pkg}`)).split('\n')[0].replace('package:', '').trim();
    await adb(['pull', apkPath, tmp], { timeout: 600000 });
    const badging = await run('aapt', ['dump', 'badging', tmp], { maxBuffer: 256 << 20 }).catch((e) => String(e.message));
    // aapt can't parse every modern APK; fall back to a readable name and a launcher-looking PNG.
    const label = (badging.match(/application-label:'([^']*)'/) || badging.match(/application: label='([^']*)'/) || [])[1] || prettify(pkg);
    const listing = await run('unzip', ['-Z1', tmp]).catch(() => '');
    const entries = listing.split('\n');
    const pickPng = (p) => p && /\.(png|webp)$/.test(p) && entries.includes(p) ? p : null;
    const banner = pickPng((badging.match(/banner='([^']*)'/) || [])[1]);
    const iconCandidates = [...badging.matchAll(/application-icon-\d+:'([^']*)'/g)].map((m) => m[1]).reverse();
    let icon = iconCandidates.map(pickPng).find(Boolean);
    const rank = (e) => ['xxxhdpi', 'xxhdpi', 'xhdpi', 'hdpi', 'mdpi'].findIndex((d) => e.includes(d));
    const byDensity = (a, b) => (rank(a) < 0 ? 9 : rank(a)) - (rank(b) < 0 ? 9 : rank(b));
    if (!icon) {
      const name = ((badging.match(/application: label='[^']*' icon='([^']*)'/) || [])[1] || '').split('/').pop().replace(/\.\w+$/, '') || 'ic_launcher';
      icon = entries.filter((e) => /\.(png|webp)$/.test(e) && e.includes(name) && !e.includes('foreground') && !e.includes('background')).sort(byDensity)[0] || null;
      if (!icon) {
        icon = entries.filter((e) => /^res\/.*(mipmap|drawable).*\/[^/]*launcher[^/]*\.(png|webp)$/i.test(e) && !/foreground|background|notif|monochrome/i.test(e)).sort(byDensity)[0] || null;
      }
    }
    const extract = async (entry, kind) => {
      if (!entry) return null;
      const buf = await run('unzip', ['-p', tmp, entry], { encoding: 'buffer' });
      const file = `${pkg}.${kind}${path.extname(entry)}`;
      fs.writeFileSync(path.join(ICONS, file), buf);
      return file;
    };
    const meta = { pkg, ver, label, banner: await extract(banner, 'banner'), icon: await extract(icon, 'icon') };
    fs.writeFileSync(metaPath(pkg), JSON.stringify(meta));
  } catch (e) {
    if (!readMeta(pkg)) fs.writeFileSync(metaPath(pkg), JSON.stringify({ pkg, ver: '0', label: prettify(pkg), banner: null, icon: null, error: e.message }));
  } finally {
    fs.rmSync(tmp, { force: true });
    metaBusy.delete(pkg);
  }
}

let metaQueue = Promise.resolve();
async function getApps(force = false) {
  if (force || Date.now() - appsCache.at > 60000) {
    const list = await listLaunchable();
    appsCache = { at: Date.now(), list };
    for (const { pkg } of list) metaQueue = metaQueue.then(() => buildMeta(pkg));
  }
  return appsCache.list.map(({ pkg, tv, user }) => {
    const m = readMeta(pkg) || {};
    return {
      pkg, tv, user, removable: user && !PROTECTED.has(pkg),
      label: m.label || prettify(pkg),
      banner: m.banner ? `/icons/${m.banner}` : null, icon: m.icon ? `/icons/${m.icon}` : null,
      loading: !m.label || metaBusy.has(pkg),
    };
  }).sort((a, b) => a.label.localeCompare(b.label));
}
function prettify(pkg) {
  const last = pkg.split('.').filter((p) => !['com', 'org', 'android', 'tv', 'app', 'me', 'market'].includes(p)).pop() || pkg;
  return last.charAt(0).toUpperCase() + last.slice(1);
}
// Readable names for background processes that aren't launchable apps.
const SYSTEM_LABELS = {
  'com.google.android.gms': 'Google Play services', 'com.google.process.gservices': 'Google Play services',
  'com.android.systemui': 'System interface', 'com.android.inputmethod.latin': 'Keyboard',
  'com.google.android.leanback.ime': 'Keyboard', 'me.efesser.flauncher': 'Home screen (FLauncher)',
  'com.anydesk.adcontrol.ad1': 'AnyDesk helper', 'com.android.phone': 'Phone service',
  'com.android.bluetooth': 'Bluetooth', 'com.android.providers.tv': 'TV provider', 'com.android.se': 'Secure element',
  'com.google.android.ext.services': 'Android services', 'android.ext.services': 'Android services',
};
function labelFor(pkg) {
  if (SYSTEM_LABELS[pkg]) return SYSTEM_LABELS[pkg];
  const m = readMeta(pkg);
  return (m && m.label) || prettify(pkg);
}

async function getRunning() {
  const out = await psh('ps -A -o USER,RSS,NAME');
  const byPkg = new Map();
  for (const line of out.split('\n').slice(1)) {
    const [user, rss, name] = line.trim().split(/\s+/);
    if (!user || !/^u0_a\d+$/.test(user) || !name || !name.includes('.')) continue;
    let pkg = name.split(':')[0];
    if (pkg.startsWith('com.google.android.gms') || pkg === 'com.google.process.gservices') pkg = 'com.google.android.gms';
    byPkg.set(pkg, (byPkg.get(pkg) || 0) + (+rss || 0));
  }
  const launchable = new Set(appsCache.list.map((a) => a.pkg));
  return [...byPkg.entries()].map(([pkg, rssKb]) => ({
    pkg, label: labelFor(pkg), rssKb, app: launchable.has(pkg), closable: !PROTECTED.has(pkg) && !pkg.startsWith('com.google.android.gms'),
  })).sort((a, b) => b.rssKb - a.rssKb);
}

// ---------- actions ----------
// App -> its launch screen, found once and remembered. Starting that directly takes ~0.2 s; `monkey`
// (the old way, kept as a fallback) starts a whole Java tool first and takes ~1.8 s on this box.
const launchCache = new Map();
async function launch(pkg) {
  if (!validPkg(pkg)) throw new Error('Invalid app id');
  let comp = launchCache.get(pkg);
  if (!comp) {
    for (const cat of ['LEANBACK_LAUNCHER', 'LAUNCHER']) {
      const res = await qsh(`cmd package resolve-activity --brief -c android.intent.category.${cat} ${pkg}`);
      const line = res.split('\n').map((l) => l.trim()).filter((l) => l.startsWith(`${pkg}/`)).pop();
      if (line && /^[A-Za-z][\w.]*\/[\w.$]+$/.test(line)) { comp = line; launchCache.set(pkg, comp); break; }
    }
  }
  if (comp) {
    const res = await qsh(`am start -n ${quote(comp)}`);
    if (!/Error|does not exist/.test(res)) return;
    launchCache.delete(pkg);
  }
  const out = await shell(`monkey -p ${pkg} -c android.intent.category.LEANBACK_LAUNCHER 1 2>&1`);
  if (/No activities found/.test(out)) await shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
}
async function closeApp(pkg) {
  if (!validPkg(pkg) || PROTECTED.has(pkg)) throw new Error('This app can’t be closed from here');
  await qsh(`am force-stop ${pkg}`);
}
async function closeAll() {
  const running = await getRunning();
  const targets = running.filter((r) => r.app && r.closable).map((r) => r.pkg);
  if (targets.length) await qsh(targets.map((p) => `am force-stop ${p}`).join('; '));
  return targets.length;
}
async function uninstall(pkg) {
  if (!validPkg(pkg) || PROTECTED.has(pkg)) throw new Error('This app can’t be removed from here');
  const p = (await shell(`pm path ${pkg}`)).trim();
  if (!p.includes('/data/app/')) throw new Error('Only apps you installed can be removed');
  const out = await shell(`pm uninstall ${pkg}`);
  if (!/Success/.test(out)) throw new Error(out.trim() || 'Uninstall failed');
  fs.rmSync(metaPath(pkg), { force: true });
  appsCache.at = 0;
}
async function installApk(file) {
  const remote = `/data/local/tmp/tvb-${crypto.randomBytes(4).toString('hex')}.apk`;
  try {
    await adb(['push', file, remote], { timeout: 15 * 60000 });
    const out = await shell(`pm install -r ${remote} 2>&1; rm -f ${remote}`, { timeout: 10 * 60000 });
    if (!/Success/.test(out)) throw new Error(out.trim().split('\n').pop() || 'Install failed');
    appsCache.at = 0;
  } finally {
    fs.rmSync(file, { force: true });
  }
}
async function saveUpload(req) {
  const len = +req.headers['content-length'] || 0;
  if (len > MAX_APK) throw new Error('File is too large (600 MB max)');
  const file = path.join(UPLOADS, `${crypto.randomBytes(6).toString('hex')}.apk`);
  let size = 0;
  req.on('data', (c) => { size += c.length; if (size > MAX_APK) req.destroy(new Error('File is too large (600 MB max)')); });
  await pipeline(req, fs.createWriteStream(file));
  return file;
}
// Links may only point at the public internet: no loopback, home network, Tailscale (100.64/10),
// link-local, multicast or other special ranges. IPv6 ranges that can carry an IPv4 address
// (mapped, compatible, NAT64, 6to4, Teredo) are refused outright rather than decoded.
// Separate lists: a BlockList also matches IPv4 addresses against IPv4-mapped IPv6 rules.
const BLOCKED4 = new net.BlockList();
[['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]].forEach(([a, p]) => BLOCKED4.addSubnet(a, p, 'ipv4'));
const BLOCKED6 = new net.BlockList();
[['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]].forEach(([a, p]) => BLOCKED6.addSubnet(a, p, 'ipv6'));
BLOCKED6.addAddress('::1', 'ipv6');
function isPublicIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) return !BLOCKED4.check(ip, 'ipv4');
  if (family === 6) return !BLOCKED6.check(ip, 'ipv6');
  return false;
}
// DNS lookup used for the actual connection: every resolved address must be public, and the socket
// connects to an address that passed, so a DNS answer can't change between check and connect.
function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, { all: true }).then((addrs) => {
    if (!addrs.length) return cb(new Error('That link’s address couldn’t be found'));
    if (!addrs.every((a) => isPublicIp(a.address))) return cb(new Error('Only links to the public internet can be installed'));
    const pick = addrs.find((a) => !options.family || a.family === options.family) || addrs[0];
    if (options.all) return cb(null, [pick]);
    cb(null, pick.address, pick.family);
  }, () => cb(new Error('That link’s address couldn’t be found')));
}
function getOnce(u) {
  return new Promise((resolve, reject) => {
    if (!/^https?:$/.test(u.protocol)) return reject(new Error('Only http and https links work'));
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !isPublicIp(host)) return reject(new Error('Only links to the public internet can be installed'));
    const mod = u.protocol === 'https:' ? require('https') : http;
    const req = mod.get(u, { lookup: safeLookup, timeout: 30000 }, resolve);
    req.on('timeout', () => req.destroy(new Error('The download timed out')));
    req.on('error', reject);
  });
}
async function downloadApk(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error('That isn’t a valid link'); }
  let res;
  for (let hop = 0; ; hop++) {
    if (hop > 5) throw new Error('Too many redirects');
    res = await getOnce(u);
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      u = new URL(res.headers.location, u);
      continue;
    }
    break;
  }
  if (res.statusCode !== 200) { res.resume(); throw new Error('Download failed'); }
  if (+res.headers['content-length'] > MAX_APK) { res.destroy(); throw new Error('File is too large (600 MB max)'); }
  const file = path.join(UPLOADS, `${crypto.randomBytes(6).toString('hex')}.apk`);
  let size = 0;
  res.on('data', (c) => { size += c.length; if (size > MAX_APK) res.destroy(new Error('File is too large (600 MB max)')); });
  try { await pipeline(res, fs.createWriteStream(file)); } catch (e) { fs.rmSync(file, { force: true }); throw e; }
  return file;
}
// ---------- display: HDMI output mode + picture size via Allwinner's display_output service (the same
// calls TV Settings makes; saved for the bootloader, so they survive reboots), and Android's UI size ----------
const MODE_LABELS = {
  0: '480i, 60 Hz', 1: '576i, 50 Hz', 2: '480p, 60 Hz', 3: '576p, 50 Hz', 4: '720p, 50 Hz', 5: '720p, 60 Hz',
  6: '1080i, 50 Hz', 7: '1080i, 60 Hz', 8: '1080p, 24 Hz', 9: '1080p, 50 Hz', 10: '1080p, 60 Hz', 14: '1080p, 25 Hz', 15: '1080p, 30 Hz',
};
// Interface size presets: fewer rendered pixels also means less work for the weak GPU.
const UI_PRESETS = {
  standard: { size: null, density: null },      // 1920x1080 at 240 dpi
  larger: { size: '1280x720', density: 180 },   // ~12% bigger, 2.25x fewer pixels
  crt: { size: '1024x576', density: 160 },      // ~25% bigger, 3.5x fewer pixels; suits a 14" CRT
};
function parcelInts(out) {
  const words = (String(out).replace(/0x[0-9a-f]+:/gi, '').match(/\b[0-9a-f]{8}\b/gi) || []).map((w) => parseInt(w, 16) | 0);
  if (!words.length || words[0] !== 0) throw new Error('Display service call failed');
  return words.slice(1);
}
const dispCall = async (code, ...args) => parcelInts(await qsh(`service call display_output ${code} ${args.map((a) => `i32 ${a | 0}`).join(' ')}`));

async function getDisplay() {
  const [mode] = await dispCall(4, 0);
  const sup = await dispCall(12, 0, 4);
  const supported = sup.slice(1, 1 + sup[0]).filter((m) => MODE_LABELS[m]).sort((a, b) => a - b);
  const mg = await dispCall(16, 0);
  const [left, , top] = mg.slice(1);
  const wm = await shell('wm size; wm density');
  const size = (wm.match(/Override size: (\S+)/) || [])[1] || null;
  const density = +((wm.match(/Override density: (\d+)/) || [])[1] || 0) || null;
  const ui = Object.entries(UI_PRESETS).find(([, p]) => p.size === size && p.density === density);
  const ov = (await shell('dumpsys window displays | grep -m1 mDisplayInfoOverscan')).match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  return {
    edges: ov ? { l: +ov[1], t: +ov[2], r: +ov[3], b: +ov[4] } : { l: 0, t: 0, r: 0, b: 0 },
    mode, modeLabel: MODE_LABELS[mode] || `Mode ${mode}`,
    supported: supported.map((id) => ({ id, label: MODE_LABELS[id] })),
    margin: { h: left || 100, v: top || 100 },
    ui: ui ? ui[0] : 'custom',
  };
}
async function setDisplay(body) {
  // Re-sending the current resolution makes the TV blink, so only change it when it differs.
  if (body.mode !== undefined && (body.mode | 0) !== (await dispCall(4, 0))[0]) {
    const mode = body.mode | 0;
    const sup = await dispCall(12, 0, 4);
    if (!sup.slice(1, 1 + sup[0]).includes(mode)) throw new Error('The TV doesn’t accept that resolution');
    await dispCall(5, 0, mode);
  }
  if (body.h !== undefined || body.v !== undefined) {
    const pct = (v) => Math.max(50, Math.min(100, Math.round(+v) || 100));
    await dispCall(18, 0, pct(body.h), pct(body.v));
  }
  // Per-edge trim (Android's overscan, in interface pixels): pulls each edge in on its own, which also
  // lets the picture be moved. Applied after the interface size, since it is measured in its pixels.
  const setEdges = async () => {
    if (!body.edges) return;
    const e = ['l', 't', 'r', 'b'].map((k) => Math.max(0, Math.min(200, Math.round(+body.edges[k]) || 0)));
    await shell(e.some(Boolean) ? `wm overscan ${e.join(',')}` : 'wm overscan reset');
  };
  if (body.ui !== undefined) {
    const p = UI_PRESETS[body.ui];
    if (!p) throw new Error('Unknown interface size');
    await shell(p.size ? `wm size ${p.size}; wm density ${p.density}` : 'wm size reset; wm density reset');
  }
  await setEdges();
  return getDisplay();
}

// Named screen presets (output mode, picture width/height, interface size), stored on the server so
// they're the same from every device.
const PRESETS_FILE = path.join(DATA, 'screen-presets.json');
const readPresets = () => { try { return JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8')); } catch { return {}; } };
async function savePreset(name) {
  const n = String(name || '').trim().slice(0, 40);
  if (!n) throw new Error('Give the preset a name');
  const d = await getDisplay();
  const all = readPresets();
  const w = await warpStatus();
  const before = w.on ? readJsonFile(WARP_BEFORE, null) : null;
  all[n] = {
    mode: d.mode, ui: d.ui === 'custom' ? 'standard' : d.ui,
    // with the warp on, the size/edges to keep are the ones it took over from
    h: before ? before.h : d.margin.h, v: before ? before.v : d.margin.v, edges: before ? before.edges : d.edges,
    warp: { on: w.on, corners: w.corners, bow: w.bow, round: w.round },
  };
  fs.writeFileSync(PRESETS_FILE, JSON.stringify(all, null, 2));
  return all;
}
async function applyPreset(name) {
  const p = readPresets()[name];
  if (!p) throw new Error('No preset with that name');
  if (await warpRunning()) await stopWarp();
  const d = await setDisplay({ ui: p.ui, h: p.h, v: p.v, mode: p.mode, edges: p.edges || { l: 0, t: 0, r: 0, b: 0 } });
  if (p.warp) fs.writeFileSync(WARP_CFG, JSON.stringify(cleanWarp(p.warp)));
  if (p.warp?.on) { await startWarp(); return getDisplay(); }
  return d;
}

// ---------- CRT warp (box/crtwarp): bends the whole screen with four free corners and a bow per edge ----------
// The daemon runs as root via app_process and reads its shape from a JSON file on the box; the server keeps
// the master copy. While the warp is on it does all the placing, so the hardware size goes to 100% and the
// edge trims to 0; the previous placement is put back when it's turned off.
const WARP_JAR = path.join(__dirname, 'assets', 'crtwarp.jar');
const WARP_JAR_BOX = '/data/local/tmp/crtwarp.jar';
const WARP_DIR = '/data/local/tmp/crtwarp';
const WARP_CFG = path.join(DATA, 'warp.json');
const WARP_BEFORE = path.join(DATA, 'warp-before.json');
const WARP_WANTED = path.join(DATA, 'warp-wanted'); // present while the user wants bending on
const WARP_PROC = 'com[.]crtwarp[.]Main'; // bracketed so the pgrep/pkill command line never matches itself
const readJsonFile = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
function cleanWarp(c) {
  const num = (v, lo, hi, d) => { const n = +v; return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  const corners = Array.isArray(c?.corners) && c.corners.length === 8 ? c.corners.map((v, i) => num(v, -0.25, 1.25, [0, 0, 1, 0, 1, 1, 0, 1][i])) : [0, 0, 1, 0, 1, 1, 0, 1];
  const bow = Array.isArray(c?.bow) && c.bow.length === 4 ? c.bow.map((v) => num(v, -0.2, 0.2, 0)) : [0, 0, 0, 0];
  return { corners, bow, round: num(c?.round, 0, 0.4, 0) };
}
const warpRunning = async () => /\d/.test(await shell(`pgrep -f '${WARP_PROC}' || true`));
const warpLine = (cfg) => {
  const b64 = Buffer.from(JSON.stringify({ ...cfg, capture: [1024, 576], draw: [1280, 720] })).toString('base64');
  return `mkdir -p ${WARP_DIR} && echo ${b64} | base64 -d > ${WARP_DIR}/config.tmp && mv ${WARP_DIR}/config.tmp ${WARP_DIR}/config.json`;
};
// Before starting: written and waited for. While dragging: through the open root shell, near-instant.
const pushWarpConfig = async (cfg) => { await shell(`su 0 sh -c '${warpLine(cfg)}'`); };
let warpOnCache = false;
async function warpStatus() {
  const on = await warpRunning();
  warpOnCache = on;
  let fps = null;
  if (on) { try { fps = JSON.parse(await shell(`cat ${WARP_DIR}/status.json 2>/dev/null`)).fps ?? null; } catch {} }
  return { on, fps, ...cleanWarp(readJsonFile(WARP_CFG, null)) };
}
async function setWarpConfig(body) {
  const cfg = cleanWarp(body);
  fs.writeFileSync(WARP_CFG, JSON.stringify(cfg));
  if (warpOnCache) rootsh.write(warpLine(cfg));
  return cfg;
}
async function startWarp() {
  fs.writeFileSync(WARP_WANTED, '1');
  if (await warpRunning()) return warpStatus();
  const d = await getDisplay();
  if (!fs.existsSync(WARP_BEFORE)) fs.writeFileSync(WARP_BEFORE, JSON.stringify({ h: d.margin.h, v: d.margin.v, edges: d.edges }));
  // First time: start from the current picture placement, so turning it on changes nothing visible.
  if (!fs.existsSync(WARP_CFG)) {
    const pl = readJsonFile(WARP_BEFORE, null) || { h: d.margin.h, v: d.margin.v, edges: d.edges };
    const sh = pl.h / 100, sv = pl.v / 100, e = pl.edges;
    const l = (1 - sh) / 2 + e.l * 2 / 1024 * sh, r = 1 - ((1 - sh) / 2 + e.r * 2 / 1024 * sh);
    const t = (1 - sv) / 2 + e.t * 2 / 576 * sv, b = 1 - ((1 - sv) / 2 + e.b * 2 / 576 * sv);
    fs.writeFileSync(WARP_CFG, JSON.stringify(cleanWarp({ corners: [l, t, r, t, r, b, l, b], bow: [0, 0, 0, 0] })));
  }
  const size = fs.statSync(WARP_JAR).size;
  const there = +(await shell(`stat -c %s ${WARP_JAR_BOX} 2>/dev/null || echo 0`)).trim() || 0;
  if (there !== size) await adb(['push', WARP_JAR, WARP_JAR_BOX]);
  await pushWarpConfig(cleanWarp(readJsonFile(WARP_CFG, null)));
  await shell('su 0 rm -f /sdcard/crtwarp-off');
  await setDisplay({ h: 100, v: 100, edges: { l: 0, t: 0, r: 0, b: 0 } });
  await shell(`su 0 sh -c 'CLASSPATH=${WARP_JAR_BOX} nohup app_process / com.crtwarp.Main run > ${WARP_DIR}/log.txt 2>&1 < /dev/null &'`);
  for (let i = 0; i < 20 && !(await warpRunning()); i++) await new Promise((r) => setTimeout(r, 250));
  return warpStatus();
}
async function stopWarp() {
  fs.rmSync(WARP_WANTED, { force: true });
  if (await warpRunning()) {
    await shell(`su 0 pkill -f '${WARP_PROC}'`);
    for (let i = 0; i < 20 && (await warpRunning()); i++) await new Promise((r) => setTimeout(r, 250));
  }
  // Belt and braces: always put the TV back on the normal picture.
  await shell(`su 0 sh -c 'CLASSPATH=${WARP_JAR_BOX} app_process / com.crtwarp.Main restore' 2>/dev/null || true`);
  const before = readJsonFile(WARP_BEFORE, null);
  if (before) { await setDisplay(before); fs.rmSync(WARP_BEFORE, { force: true }); }
  return warpStatus();
}

// Keeps bending on when the user wants it: after the box restarts (or loses power, or the daemon dies) it
// isn't running any more, so start it again. Gives up after 3 failed tries in 10 minutes.
let warpTries = [];
setInterval(async () => {
  if (!fs.existsSync(WARP_WANTED)) return;
  try {
    if (await warpRunning()) { warpTries = []; return; }
    const now = Date.now();
    warpTries = warpTries.filter((t) => now - t < 10 * 60000);
    if (warpTries.length >= 3) return;
    warpTries.push(now);
    // give a freshly booted box a moment to finish starting
    const up = parseFloat(await shell('cat /proc/uptime')) || 999;
    if (up < 40) { warpTries.pop(); return; }
    console.log('bending should be on but is not running (box restarted?), turning it back on');
    await startWarp();
  } catch { /* box unreachable (off or restarting); try again next round */ }
}, 20000);

// Full-screen test pattern for lining the picture up: a still video played in VLC until hidden.
// card: full test card; grid: crosshatch, circles and edge rulers; edges: simple coloured frames.
const PATTERNS = { card: 'crt-card.mp4', grid: 'crt-grid.mp4', edges: 'crt-test.mp4' };
// VLC normally keeps a video's shape, which would hide where each edge really is, so while the pattern
// is up VLC is set to "fill" (stretch to the area); its own setting is put back when the pattern is hidden.
const VLC_PREFS = '/data/data/org.videolan.vlc/shared_prefs/org.videolan.vlc_preferences.xml';
const VLC_OLD = '/data/local/tmp/vlc_ratio.old';
async function testPattern(on, which = 'card') {
  await shell('am force-stop org.videolan.vlc');
  if (!on) {
    await shell(`su 0 sh -c '[ -f ${VLC_OLD} ] || exit 0; sed -i "/name=\\"video_ratio\\"/d" ${VLC_PREFS}; ` +
      `old=$(cat ${VLC_OLD}); [ -n "$old" ] && sed -i "s#</map>#    <int $old />\n</map>#" ${VLC_PREFS}; restorecon ${VLC_PREFS}; rm -f ${VLC_OLD}'`);
    return { on: false };
  }
  const file = PATTERNS[which] || PATTERNS.card;
  const PATTERN = path.join(__dirname, 'assets', file), PATTERN_ON_BOX = `/sdcard/Download/${file}`;
  const size = fs.statSync(PATTERN).size;
  const there = +(await shell(`stat -c %s ${PATTERN_ON_BOX} 2>/dev/null || echo 0`)).trim() || 0;
  if (there !== size) await adb(['push', PATTERN, PATTERN_ON_BOX], { timeout: 5 * 60000 });
  await shell(`su 0 sh -c '[ -f ${VLC_OLD} ] || { grep -o "name=\\"video_ratio\\" value=\\"[0-9]*\\"" ${VLC_PREFS} > ${VLC_OLD}; true; }; ` +
    `sed -i "/name=\\"video_ratio\\"/d; s#</map>#    <int name=\\"video_ratio\\" value=\\"2\\" />\n</map>#" ${VLC_PREFS}; restorecon ${VLC_PREFS}'`);
  await shell(`am start -n org.videolan.vlc/org.videolan.vlc.gui.video.VideoPlayerActivity -d file://${PATTERN_ON_BOX} -t video/mp4`);
  return { on: true };
}

// Closes apps running in the background (Android's own "safe to kill" list: never the app on screen or
// services such as Tailscale) and compacts memory, then reports how much is available.
// "Restore original picture": the plain picture the box sends (no bend, no trims, full size), keeping the
// resolution and interface size. The current setup is saved first as the preset "Before restore".
async function restoreScreen() {
  await savePreset('Before restore');
  await testPattern(false).catch(() => {});
  await stopWarp();
  await setDisplay({ h: 100, v: 100, edges: { l: 0, t: 0, r: 0, b: 0 } });
  return getDisplay();
}
async function freeMemory() {
  const avail = async () => +(await shell("grep MemAvailable /proc/meminfo | tr -s ' ' | cut -d' ' -f2")).trim() || 0;
  const before = await avail();
  await shell('am kill-all');
  await shell("su 0 sh -c 'sync; echo 1 > /proc/sys/vm/compact_memory' 2>/dev/null || true");
  await new Promise((r) => setTimeout(r, 1500));
  const after = await avail();
  return { freedKb: Math.max(0, after - before), availKb: after };
}
async function freeStorage() {
  const before = await shell('df /data | tail -1 | tr -s " " | cut -d" " -f4');
  await shell('pm trim-caches 999G', { timeout: 120000 });
  const after = await shell('df /data | tail -1 | tr -s " " | cut -d" " -f4');
  return Math.max(0, (+after - +before) || 0);
}

// ---------- http ----------
function send(res, code, body, type = 'application/json', extra = {}) {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(data);
}
function readJson(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
function serveFile(res, root, rel, cache) {
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root)) return send(res, 404, { error: 'Not found' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cache || 'no-cache' });
    res.end(data);
  });
}
// ws-scrcpy's page plus a hook that hands the dashboard its stream socket. The box only accepts touch
// input on a connection that is also receiving video, so touches are sent on the browser's own stream.
const PLAYER_HOOK = `<base href="/scrcpy/"><script>(function () {
  var W = window.WebSocket;
  function H(u, p) { var s = p ? new W(u, p) : new W(u); if (String(u).indexOf('proxy-adb') >= 0) window.__tvboxStream = s; return s; }
  H.prototype = W.prototype; H.CONNECTING = 0; H.OPEN = 1; H.CLOSING = 2; H.CLOSED = 3;
  window.WebSocket = H;
})();</script>`;
function servePlayer(res) {
  http.get({ host: '127.0.0.1', port: SCRCPY_PORT, path: '/' }, (up) => {
    let html = '';
    up.setEncoding('utf8');
    up.on('data', (c) => { html += c; });
    up.on('end', () => send(res, 200, html.replace('<head>', `<head>${PLAYER_HOOK}`), 'text/html; charset=utf-8'));
  }).on('error', () => send(res, 502, { error: 'Screen service is not running' }));
}
function proxyHttp(req, res) {
  const upstream = http.request({ host: '127.0.0.1', port: SCRCPY_PORT, method: req.method, path: req.url.replace(/^\/scrcpy/, '') || '/', headers: req.headers }, (up) => {
    res.writeHead(up.statusCode, up.headers);
    up.pipe(res);
  });
  upstream.on('error', () => send(res, 502, { error: 'Screen service is not running' }));
  req.pipe(upstream);
}

// Requests must be addressed to the dashboard (DNS rebinding); state changes and sockets must come
// from the dashboard page itself (CSRF / WebSocket hijacking). The session cookie is SameSite=Strict.
const hostAllowed = (req) => HOSTS.size === 0 || HOSTS.has(req.headers.host) || HOSTS.has(req.headers['x-forwarded-host']);
const originAllowed = (req) => { const o = req.headers.origin; return !!o && (ORIGINS.length === 0 || ORIGINS.includes(o)); };
const isSecure = (req) => req.headers['x-forwarded-proto'] === 'https' || (req.headers.origin || '').startsWith('https:');
// Files the login page needs before signing in.
const OPEN_FILES = new Set(['/login.html', '/login.js', '/app.css', '/favicon.svg', '/manifest.webmanifest', '/sw.js', '/icon-192.png', '/icon-512.png']);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (!hostAllowed(req)) return send(res, 421, { error: 'Unknown host' });
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const jsonBody = (req.headers['content-type'] || '').startsWith('application/json');
    const upload = p === '/api/install-upload' && req.headers['content-type'] === 'application/vnd.android.package-archive';
    if (!originAllowed(req) || !(jsonBody || upload)) return send(res, 403, { error: 'Requests must come from the dashboard' });
  }
  try {
    if (p === '/api/login' && req.method === 'POST') {
      const r = auth.tryLogin(req, (await readJson(req)).password);
      if (!r.ok) return send(res, 401, { error: r.error });
      return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': auth.setCookie(isSecure(req)) });
    }
    if (p === '/api/logout' && req.method === 'POST') return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': auth.clearCookie() });
    if (OPEN_FILES.has(p)) return serveFile(res, PUBLIC, p.slice(1));

    if (!auth.isAuthed(req)) {
      if (p.startsWith('/api/') || p.startsWith('/scrcpy') || p.startsWith('/icons/')) return send(res, 401, { error: 'Sign in first' });
      res.writeHead(302, { Location: '/login.html' });
      return res.end();
    }

    if (p === '/scrcpy/player.html') return servePlayer(res);
    if (p.startsWith('/scrcpy')) return proxyHttp(req, res);
    if (p === '/api/status') return send(res, 200, await getStatus());
    if (p === '/api/system') return send(res, 200, await getSystem());
    if (p === '/api/apps') return send(res, 200, await getApps(url.searchParams.has('refresh')));
    if (p === '/api/running') return send(res, 200, await getRunning());
    if (p === '/api/display' && req.method === 'GET') return send(res, 200, await getDisplay());
    if (p === '/api/presets' && req.method === 'GET') return send(res, 200, readPresets());
    if (p === '/api/warp' && req.method === 'GET') return send(res, 200, await warpStatus());
    if (p === '/api/screenshot') {
      const png = await adb(['exec-out', 'screencap', '-p'], { encoding: 'buffer', timeout: 20000 });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Disposition': `attachment; filename="tvbox-${Date.now()}.png"` });
      return res.end(png);
    }
    if (req.method === 'POST') {
      if (p === '/api/install-upload') {
        const file = await saveUpload(req);
        await installApk(file);
        return send(res, 200, { ok: true });
      }
      const body = await readJson(req);
      if (p === '/api/key') { await pressKey(body.key, body.action || 'press'); return send(res, 200, { ok: true }); }
      if (p === '/api/text') { await typeText(body.text || ''); return send(res, 200, { ok: true }); }
      if (p === '/api/launch') { await launch(String(body.pkg || '')); return send(res, 200, { ok: true }); }
      if (p === '/api/close') { await closeApp(body.pkg); return send(res, 200, { ok: true }); }
      if (p === '/api/close-all') return send(res, 200, { ok: true, closed: await closeAll() });
      if (p === '/api/uninstall') { await uninstall(body.pkg); return send(res, 200, { ok: true }); }
      if (p === '/api/install-url') { await installApk(await downloadApk(String(body.url || ''))); return send(res, 200, { ok: true }); }
      if (p === '/api/free-storage') return send(res, 200, { ok: true, freedKb: await freeStorage() });
      if (p === '/api/free-memory') return send(res, 200, { ok: true, ...(await freeMemory()) });
      if (p === '/api/screen/restore') return send(res, 200, await restoreScreen());
      if (p === '/api/display') return send(res, 200, await setDisplay(body));
      if (p === '/api/presets/save') return send(res, 200, await savePreset(body.name));
      if (p === '/api/presets/apply') return send(res, 200, await applyPreset(String(body.name || '')));
      if (p === '/api/test-pattern') return send(res, 200, await testPattern(!!body.on, String(body.which || 'card')));
      if (p === '/api/presets/delete') {
        const all = readPresets(); delete all[String(body.name || '')];
        fs.writeFileSync(PRESETS_FILE, JSON.stringify(all, null, 2)); return send(res, 200, all);
      }
      if (p === '/api/presets/rename') {
        const all = readPresets(), from = String(body.from || ''), to = String(body.to || '').trim().slice(0, 40);
        if (!all[from]) throw new Error('No preset with that name');
        if (!to) throw new Error('Give the preset a name');
        if (to !== from && all[to]) throw new Error('A preset with that name already exists');
        const next = {}; for (const [k, v] of Object.entries(all)) next[k === from ? to : k] = v; // keep the order
        fs.writeFileSync(PRESETS_FILE, JSON.stringify(next, null, 2)); return send(res, 200, next);
      }
      if (p === '/api/warp') return send(res, 200, body.on ? await startWarp() : await stopWarp());
      if (p === '/api/warp/config') return send(res, 200, await setWarpConfig(body));
      if (p === '/api/power') {
        const a = body.action;
        if (a === 'reboot') { adb(['reboot']).catch(() => {}); return send(res, 200, { ok: true }); }
        if (!['sleep', 'wake', 'power'].includes(a)) return send(res, 400, { error: 'Unknown power action' });
        // The fast input device is ignored while the box sleeps, so waking goes through Android itself
        // (a few seconds, but it always works). Sleep keeps Wi-Fi and Tailscale up and turns HDMI off.
        if (a === 'wake') await shell('input keyevent KEYCODE_WAKEUP');
        else await pressKey(a); // 'power' toggles sleep/wake via the box's power-button helper (box/powerkey)
        return send(res, 200, { ok: true });
      }
    }
    if (p.startsWith('/icons/')) return serveFile(res, ICONS, p.slice(7), 'max-age=86400');
    return serveFile(res, PUBLIC, p === '/' ? 'index.html' : p.slice(1));
  } catch (e) {
    send(res, 500, { error: e.message });
  }
});

// ---------- websockets: instant control channel + ws-scrcpy video tunnel ----------
function handleControl(conn) {
  conn.onmessage = async (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    try {
      if (m.t === 'key') await pressKey(m.key, m.action || 'press');
      else if (m.t === 'text') await typeText(m.s || '');
      else if (m.t === 'mv') { await input.ensure(); input.move(m.dx, m.dy); }
      else if (m.t === 'btn') await input.button(m.b, m.a || 'click');
      else if (m.t === 'wheel') await input.scroll(m.dy);
      else if (m.t === 'ping') conn.send(JSON.stringify({ t: 'pong', id: m.id }));
    } catch (e) {
      conn.send(JSON.stringify({ t: 'error', error: e.message }));
    }
  };
}

server.on('upgrade', (req, socket, head) => {
  const deny = () => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  if (!hostAllowed(req) || !originAllowed(req) || !auth.isAuthed(req)) return deny();
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/ws/control') {
    const conn = wsproto.accept(req, socket);
    if (conn) handleControl(conn);
    return;
  }
  // Only the screen-stream tunnel (adb-forwarded scrcpy video socket) may be opened through the proxy;
  // ws-scrcpy's shell, file browser and generic forwarding are not reachable.
  if (!u.pathname.startsWith('/scrcpy') || u.searchParams.get('action') !== 'proxy-adb' || u.searchParams.get('remote') !== 'tcp:8886') return deny();
  const target = net.connect(SCRCPY_PORT, '127.0.0.1', () => {
    const pth = req.url.replace(/^\/scrcpy/, '') || '/';
    const headers = Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n');
    target.write(`${req.method} ${pth} HTTP/1.1\r\n${headers}\r\n\r\n`);
    if (head && head.length) target.write(head);
    socket.pipe(target).pipe(socket);
  });
  const end = () => { socket.destroy(); target.destroy(); };
  target.on('error', end);
  socket.on('error', end);
});

// Keep the fast input channel warm so the first press is instant.
setInterval(() => { input.ensure().catch(() => {}); }, 15000);
input.ensure().catch(() => {});

server.listen(PORT, () => console.log(`dashboard on :${PORT} -> box ${TVBOX}`));

// The same dashboard on a second port, published as plain http://<tailscale IP>:<port> (traffic is
// still encrypted by Tailscale). Browsers only allow the hardware video player and app install on
// HTTPS, so on this address the page uses a software video player instead.
if (process.env.HTTP_PORT) {
  // Tag these requests so forwarded-for headers (only meaningful behind tailscale serve) are ignored.
  const plain = http.createServer((req, res) => { req.viaPlain = true; server.emit('request', req, res); });
  plain.on('upgrade', (req, socket, head) => { req.viaPlain = true; server.emit('upgrade', req, socket, head); });
  plain.listen(+process.env.HTTP_PORT, () => console.log(`dashboard also on :${process.env.HTTP_PORT} (plain http)`));
}
