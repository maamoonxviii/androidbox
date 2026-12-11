// Fast key and text input for the box: raw Linux input events written straight into the remote's
// own input device through one persistent `adb shell`, one `printf` per press (~0.1 s).
// Android's `input keyevent` starts a Java process per press, which takes 4-6 s on this box.
// The adb shell user is in the `input` group, so no root is needed.
'use strict';
const { spawn, execFile } = require('child_process');

// Devices tried in order; the first present one is used. Both are virtual devices the firmware creates.
const DEVICE_NAMES = ['Bluetooth remote', 'sunxi-ir-uinput'];
const BS = '\\';

// Dashboard key name -> Linux key code (mapped to Android keys by the device's key layout).
const LINUX_KEYS = {
  up: 103, down: 108, left: 105, right: 106, ok: 28, enter: 28, back: 158, home: 172, menu: 139,
  playpause: 164, rewind: 168, next: 163, previous: 165,
  volup: 115, voldown: 114, mute: 113, power: 116, sleep: 142, wake: 143, del: 14,
};

// US keyboard layout: character -> [linux code, needs shift]
const CHARS = {};
'abcdefghijklmnopqrstuvwxyz'.split('').forEach((c, i) => {
  const codes = [30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50, 49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45, 21, 44];
  CHARS[c] = [codes[i], false];
  CHARS[c.toUpperCase()] = [codes[i], true];
});
'1234567890'.split('').forEach((c, i) => { CHARS[c] = [2 + i, false]; });
Object.assign(CHARS, {
  ' ': [57, false], '-': [12, false], '=': [13, false], '[': [26, false], ']': [27, false], ';': [39, false],
  "'": [40, false], '`': [41, false], '\\': [43, false], ',': [51, false], '.': [52, false], '/': [53, false],
  '!': [2, true], '@': [3, true], '#': [4, true], '$': [5, true], '%': [6, true], '^': [7, true], '&': [8, true],
  '*': [9, true], '(': [10, true], ')': [11, true], '_': [12, true], '+': [13, true], '{': [26, true], '}': [27, true],
  ':': [39, true], '"': [40, true], '~': [41, true], '|': [43, true], '<': [51, true], '>': [52, true], '?': [53, true],
});
const SHIFT = 42;

// 32-bit userspace: struct input_event = timeval(8) + type(2) + code(2) + value(4), little-endian.
function ev(type, code, value) {
  const b = Buffer.alloc(16);
  b.writeUInt16LE(type, 8); b.writeUInt16LE(code, 10); b.writeInt32LE(value, 12);
  return b;
}
const SYN = ev(0, 0, 0);
const keyEvents = (code, shift) => Buffer.concat([
  ...(shift ? [ev(1, SHIFT, 1), SYN] : []),
  ev(1, code, 1), SYN, ev(1, code, 0), SYN,
  ...(shift ? [ev(1, SHIFT, 0), SYN] : []),
]);
const printfArg = (buf) => [...buf].map((x) => `${BS}x${x.toString(16).padStart(2, '0')}`).join('');

class EvdevInput {
  constructor(serial) {
    this.serial = serial;
    this.proc = null;
    this.devices = null; // name -> /dev/input/eventN
  }

  async detect() {
    const out = await new Promise((resolve, reject) => execFile('adb', ['-s', this.serial, 'shell', 'getevent -pl 2>/dev/null | grep -E "add device|name:"'],
      { timeout: 10000 }, (e, o) => (e ? reject(e) : resolve(o))));
    const found = {};
    let dev = null;
    for (const line of out.split('\n')) {
      const a = line.match(/add device \d+: (\S+)/); if (a) { dev = a[1]; continue; }
      const n = line.match(/name:\s+"(.*)"/); if (n && dev) found[n[1]] = dev;
    }
    this.devices = found;
    return found;
  }

  device() {
    for (const n of DEVICE_NAMES) if (this.devices && this.devices[n]) return this.devices[n];
    return null;
  }

  async ensure() {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed && this.device()) return;
    await this.detect();
    if (!this.device()) throw new Error('No usable input device on the box');
    this.proc = spawn('adb', ['-s', this.serial, 'shell'], { stdio: ['pipe', 'ignore', 'ignore'] });
    this.proc.on('exit', () => { this.proc = null; });
    this.proc.stdin.on('error', () => {});
  }

  async write(buf, dev) {
    await this.ensure();
    this.proc.stdin.write(`printf '${printfArg(buf)}' > ${dev || this.device()}\n`);
  }

  supports(name) { return name in LINUX_KEYS; }

  async key(name, action = 'press') {
    const code = LINUX_KEYS[name];
    if (code === undefined) throw new Error('Unsupported key');
    // KEY_WAKEUP only exists on the IR device.
    const dev = name === 'wake' && this.devices && this.devices['sunxi-ir-uinput'];
    const buf = action === 'down' ? Buffer.concat([ev(1, code, 1), SYN])
      : action === 'up' ? Buffer.concat([ev(1, code, 0), SYN]) : keyEvents(code, false);
    await this.write(buf, dev || undefined);
  }

  // ---------- mouse: the "Bluetooth remote" device is also a mouse (REL_X/REL_Y + buttons), so Android
  // shows its real pointer on the TV. Moves are batched to ~30 writes a second.
  move(dx, dy) {
    // Values come from the browser: only finite numbers, clamped per message and in total, so nothing
    // can overflow the 32-bit event field (which would throw inside the timer and crash the server).
    const clampMove = (v, lim) => (Number.isFinite(+v) ? Math.max(-lim, Math.min(lim, Math.round(+v))) : 0);
    this.pend = this.pend || { x: 0, y: 0 };
    this.pend.x = clampMove(this.pend.x + clampMove(dx, 4000), 8000);
    this.pend.y = clampMove(this.pend.y + clampMove(dy, 4000), 8000);
    if (this.moveTimer) return;
    this.moveTimer = setTimeout(() => {
      this.moveTimer = null;
      try {
        const { x, y } = this.pend;
        this.pend = { x: 0, y: 0 };
        if (x || y) this.write(Buffer.concat([...(x ? [ev(2, 0, x)] : []), ...(y ? [ev(2, 1, y)] : []), SYN]), this.mouseDevice()).catch(() => {});
      } catch { /* drop a bad move rather than crash */ }
    }, 33);
  }

  mouseDevice() { return this.devices && this.devices['Bluetooth remote']; }

  async button(name, action = 'click') {
    const code = { left: 272, right: 273, middle: 274 }[name];
    if (!code) throw new Error('Unknown button');
    const dev = this.mouseDevice();
    if (!dev) throw new Error('No mouse device on the box');
    const down = Buffer.concat([ev(1, code, 1), SYN]), up = Buffer.concat([ev(1, code, 0), SYN]);
    await this.write(action === 'down' ? down : action === 'up' ? up : Buffer.concat([down, up]), dev);
  }

  // The device has no vertical wheel, so scrolling is a short click-and-drag (which Android lists
  // scroll with), after which the pointer is put back where it was.
  async scroll(dy) {
    const dev = this.mouseDevice();
    if (!dev) throw new Error('No mouse device on the box');
    const step = Number.isFinite(+dy) ? Math.max(-400, Math.min(400, Math.round(+dy))) : 0;
    if (!step) return;
    const parts = [ev(1, 272, 1), SYN];
    const n = 6;
    for (let i = 0; i < n; i++) parts.push(ev(2, 1, Math.round(step / n)), SYN);
    parts.push(ev(1, 272, 0), SYN, ev(2, 1, -Math.round(step / n) * n), SYN);
    await this.write(Buffer.concat(parts), dev);
  }

  // Returns the characters it couldn't type (non-ASCII), so the caller can fall back for those.
  async text(s) {
    const parts = [];
    let rest = '';
    for (const ch of String(s)) {
      const k = CHARS[ch];
      if (k) parts.push(keyEvents(k[0], k[1])); else rest += ch;
    }
    for (let i = 0; i < parts.length; i += 24) await this.write(Buffer.concat(parts.slice(i, i + 24))); // keep each printf short
    return rest;
  }
}

module.exports = { EvdevInput };
