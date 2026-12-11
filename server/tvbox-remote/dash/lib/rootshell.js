// One persistent root shell on the box (`adb shell su 0 sh`) for small, frequent writes such as the CRT
// warp's shape while it's being dragged. Starting a new `adb shell` per change costs a few hundred ms;
// writing a line into an open shell is near-instant. Restarts itself if the connection drops.
'use strict';
const { spawn } = require('child_process');

class RootShell {
  constructor(serial) {
    this.serial = serial;
    this.proc = null;
  }

  ensure() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc;
    const p = spawn('adb', ['-s', this.serial, 'shell', 'su 0 sh'], { stdio: ['pipe', 'ignore', 'ignore'] });
    p.on('exit', () => { if (this.proc === p) this.proc = null; });
    p.on('error', () => { if (this.proc === p) this.proc = null; });
    p.stdin.on('error', () => {});
    this.proc = p;
    return p;
  }

  /** Runs one command line; doesn't wait for it to finish. */
  write(line) {
    this.ensure().stdin.write(`${line}\n`);
  }
}

module.exports = { RootShell };
