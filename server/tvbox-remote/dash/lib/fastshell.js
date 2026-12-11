// One long-lived `adb shell` that runs commands one after another and returns their output.
// Starting a new `adb shell` per request costs a connection handshake plus a process on the box every
// time; reusing one open shell makes small queries (status, launching, closing apps) several times faster.
// Each command's output ends with a unique marker line. If a command hangs, the shell is killed and the
// caller gets an error, so it can fall back to a normal `adb shell`.
'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');

class FastShell {
  constructor(serial) {
    this.serial = serial;
    this.proc = null;
    this.buf = '';
    this.queue = [];   // waiting { cmd, resolve, reject, timeout }
    this.current = null;
  }

  start() {
    const p = spawn('adb', ['-s', this.serial, 'shell', 'sh'], { stdio: ['pipe', 'pipe', 'ignore'] });
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => { this.buf += d; this.drain(); });
    const dead = () => {
      if (this.proc !== p) return;
      this.proc = null;
      if (this.current) { clearTimeout(this.current.timer); this.current.reject(new Error('Shell closed')); this.current = null; }
      this.buf = '';
      this.next();
    };
    p.on('exit', dead);
    p.on('error', dead);
    p.stdin.on('error', () => {});
    this.proc = p;
  }

  /** Runs a shell command line on the box and resolves with its output (stdout and stderr). */
  run(cmd, { timeout = 10000 } = {}) {
    return new Promise((resolve, reject) => {
      this.queue.push({ cmd, resolve, reject, timeout });
      if (!this.current) this.next();
    });
  }

  next() {
    if (this.current || !this.queue.length) return;
    if (!this.proc) this.start();
    const job = this.queue.shift();
    job.marker = `__fs_${crypto.randomBytes(6).toString('hex')}__`;
    job.timer = setTimeout(() => {
      // a stuck command: drop this shell so the next command gets a fresh one
      const p = this.proc; this.proc = null; this.current = null; this.buf = '';
      if (p) p.kill();
      job.reject(new Error('Box didn’t answer in time'));
      this.next();
    }, job.timeout);
    this.current = job;
    // run in a subshell so `exit` or a failing command can't end the persistent shell
    this.proc.stdin.write(`( ${job.cmd} ) 2>&1 </dev/null; echo ${job.marker}\n`);
  }

  drain() {
    const job = this.current;
    if (!job) return;
    const i = this.buf.indexOf(job.marker);
    if (i < 0) return;
    const out = this.buf.slice(0, i);
    this.buf = this.buf.slice(i + job.marker.length).replace(/^\r?\n/, '');
    clearTimeout(job.timer);
    this.current = null;
    job.resolve(out.replace(/\r/g, ''));
    this.next();
  }
}

module.exports = { FastShell };
