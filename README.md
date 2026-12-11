# androidbox

**Turn a cheap Android TV box into a clean, locked-down media box you can control from anywhere.**

Built and tested on a **Mortal T1** (Allwinner H616/H618, Android 10 posing as 14). Most of it applies to any
Allwinner box with this kind of pre-rooted firmware.

![Dashboard on desktop](docs/screenshots/dashboard-desktop.png)

| | |
|---|---|
| 🧹 **Clean system** | 44 vendor, tracking and unused apps removed; the open-source launcher FLauncher (its built-in Firebase analytics cut off the internet); vendor logging and Google's ad ID off |
| 🔒 **Locked down** | A boot firewall: nothing on your Wi-Fi can connect *into* the box except your dashboard server. Everything else goes through Tailscale |
| 📱 **Remote control from anywhere** | A password-protected web dashboard, installable as a phone app: live 1080p screen, remote with ~0.1 s key response, multi-touch, touchpad, live typing, app manager, system info |
| 🧲 **Stremio that never seeds** | A patcher for *your own* installed Stremio: its torrent engine downloads but never uploads |
| 📺 **CRT friendly** | Output mode, overscan and interface size presets, plus a *Bend the picture* editor that warps the whole screen to fit a curved tube |

**Is the box spyware?** The security investigation (BADBOX / Vo1d checks, traffic analysis against ~950 known
indicators) is in [docs/findings.md](docs/findings.md). Short version: no known malware, but the firmware is
pre-rooted, exposes unauthenticated ADB on the network and fakes its specs. This repo fixes what can be fixed.

> ⚠️ This writes to the box's `/system` partition and uses its built-in root. These boxes have no recovery path
> if a flash goes wrong (see *Firmware* below), so read the scripts before you run them. Use at your own risk.

---

## What you need

- The box, an HDMI display, and a USB mouse or keyboard for the first steps
- A PC with **Git Bash** (Windows) or a normal shell (Linux/macOS), plus `curl`, `python` and `ssh`
- A small server reachable over SSH (key login) that runs **Docker**, for the dashboard and for signing
  the patched Stremio. CasaOS is optional
- A **Tailscale** account with the PC and the server on it

## Quick start

```bash
git clone https://github.com/maamoonxviii/androidbox && cd androidbox
cp config.env.example config.env     # then fill in your addresses (config.env is git-ignored)
./setup.sh
```

### 1. Prepare the box by hand (once)

The USB port on this box only carries power (no data), so everything goes over the network.

1. Plug the box into a screen, with a mouse in the full-size USB port. Connect it to your Wi-Fi.
2. **Settings → About**, click **Build number** 7 times.
3. **Settings → Developer options**, turn on **USB debugging**. On this firmware that also opens ADB on the
   network at **port 8888**, with no authorization prompt (one of the risks the firewall closes).
4. Put the box's IP (**Settings → Network**) in `config.env` as `BOX_LAN_IP`.
5. Install Stremio from the Play Store if you want the no-seeding version (step 4 patches it).

Check: `adb connect <BOX_LAN_IP>:8888`

### 2. Run the setup

`./setup.sh` runs each script in `scripts/` in order and pauses where you need to do something on the TV.
You can also run them one at a time:

| Script | What it does |
|---|---|
| `00-download.sh` | Gets Google's ADB tools if needed, plus FLauncher, Tailscale and Moonlight (pinned versions, checksums verified) |
| `10-launcher-and-apps.sh` | Installs the apps, sets FLauncher as home, makes Tailscale an always-on VPN and opens it for login |
| `20-debloat.sh` | Uninstalls everything in [`box/debloat.txt`](box/debloat.txt). Undo with `restore-debloat.sh` |
| `30-privacy.sh` | Turns off vendor logging (it had filled 275 MB), the Google ad ID, crash reporting and background scanning |
| `40-firewall.sh` | Installs the boot firewall (Wi-Fi blocked, Tailscale allowed). **Run only after Tailscale works** |
| `45-powerkey.sh` | Makes the power button a sleep/wake toggle and keeps Wi-Fi up while asleep |
| `50-stremio.sh` | Patches, signs and installs the no-seeding Stremio (see step 4) |
| `55-stremio-server.sh` | Optional: points Stremio at an external streaming server (`STREMIO_SERVER_URL`) |
| `60-dashboard.sh` | Builds and starts the dashboard container on the server, publishes it over Tailscale HTTPS, creates its password |
| `65-moonlight.sh` | Moonlight settings tuned for a CRT over an HDMI-to-SCART converter |
| `70-fix-launcher.sh` | Adds any app missing from FLauncher's home screen. Run it whenever a new app doesn't show up |

When `10-launcher-and-apps.sh` finishes, **log into Tailscale on the TV**, allow the VPN prompt,
**disable key expiry** for the box in the Tailscale admin console, and put its Tailscale IP in `config.env`
as `BOX_TS_IP`.

### 3. CasaOS (optional)

`60-dashboard.sh` prints a command that adds the dashboard to CasaOS (needs sudo on the server).

### 4. Stremio without seeding

Stremio's Android app runs a Node.js streaming server bundled as `assets/server.js` inside the APK.
[`stremio/patch_server.py`](stremio/patch_server.py) makes three edits to its torrent engine:

1. Upload slots are forced to 0, so no regular unchokes happen.
2. The rechoke loop only chokes peers, so there's no optimistic unchoke.
3. The piece-request handler refuses every request. This is the hard stop: no file data is ever sent.

Downloading, DHT and trackers work as normal. Rare torrents can be a bit slower, because some peers favour
people who upload back.

`./scripts/50-stremio.sh` pulls **your installed Stremio** off the box, patches it, re-signs it with **your own
key** in a throwaway Docker container on the server, and installs it. This repo contains no Stremio code or APKs.

- Your key (`.cache/stremio/stremio-patch.jks` + `.pass`, random password) is created on the first build. Keep
  it: later builds signed with it install as updates. Never commit or share it.
- If a pattern no longer matches a newer Stremio, the patcher stops instead of producing a broken build.
- The Play Store can't update the patched app (different signature). Re-run the script for a newer version.
- Switching from the Play Store version means uninstalling it first, so you log into Stremio again.
  Add-ons sync back from your account.

## The dashboard

Two addresses, both Tailscale-only:

- `http://<SERVER_TS_IP>:<DASH_PORT>`: works everywhere; the live picture uses a WebAssembly software decoder.
- `https://<SERVER_TS_NAME>:<DASH_HTTPS_PORT>`: uses the browser's hardware decoder (WebCodecs) and can be
  installed as a phone app. Browsers only allow both on HTTPS, and Tailscale issues certificates for `*.ts.net`.

The password is created on first deploy: `ssh <SERVER_SSH> cat <SERVER_DIR>/.env`.
On a phone, open it and choose **Add to Home screen**.

| ![Apps](docs/screenshots/dashboard-apps.png) | ![System](docs/screenshots/dashboard-system.png) | ![Phone](docs/screenshots/dashboard-phone.png) |
|---|---|---|

- **Remote:** live screen at 1080p (off by default, so nothing streams unless you want it), a remote, live
  typing (letters appear on the TV as you type), and a **touchpad that drives the TV's real mouse pointer**:
  drag to move, tap to click, two-finger tap for Back, two fingers to scroll, press and hold to drag.
  On a computer, **Use my mouse** hands your whole mouse to the TV until Esc.
- **The live picture is a touchscreen:** tap, long-press, swipe and **multi-touch** (every finger tracked
  separately, like scrcpy). **Full screen** fills the phone and turns it sideways.
- **Android-style gestures** on the live picture (the TV's system has no navigation bar): swipe in from the
  left or right edge = Back, swipe up from the bottom = Home, swipe up and hold = Recent apps.
  Keyboard: arrows, Enter = OK, Backspace = Back, H = Home, Space = play/pause.
- **Apps:** open apps, see what's running and its memory, close one or all, install an APK from a file or a
  link, remove apps you installed. Tailscale and the launcher are protected.
- **System:** sleep, wake, restart, storage and memory, "Free up space", firewall and root status, network
  details, device info, and **Screen** (below).

### Screen and CRT

The **Screen** card sets the HDMI output resolution, the picture size and the interface size, with one-click presets:

| Setting | What it does |
|---|---|
| Output resolution | e.g. 576p (50 Hz, PAL) or 480p (60 Hz) for an HDMI-to-SCART converter. Only modes the connected TV accepts are listed. Every change asks "Keep this resolution?" and switches back by itself after 15 s |
| Picture size | Shrinks the picture (80–100%) so nothing is lost to a CRT's overscan |
| Widescreen on a 4:3 TV | *Fill the screen* (stretched) or *Keep shape* (letterboxed) |
| Interface size | *Largest* renders Android at 1024×576 instead of 1920×1080: everything ~25% bigger and 3.5× fewer pixels to draw |

These use Allwinner's `display_output` service, the same calls TV Settings makes, so they survive reboots.
On a JVC C-JT14EP through an HDMI-to-SCART converter, 1080p50 at 93% × 95% with the *Largest* interface was
the best setup (the converter showed nothing at 576p even though it listed it); that's the bundled
*CRT TV preset* (`server/tvbox-remote/presets/`).

**Bend the picture (CRT warp):** drag the four corners freely, curve each edge, rotate, nudge. It runs
`box/crtwarp`, a small root daemon that mirrors the screen into a texture and shows it through a warped mesh
(about 45 of 50 fps for moving video). Remote, keys and touch keep working. Emergency off:
`touch /sdcard/crtwarp-off`. Design: [docs/crt-warp-design.md](docs/crt-warp-design.md).

**Power:** Sleep turns HDMI off but keeps Wi-Fi and Tailscale up (`box/powerkey` holds a wake lock and disables
Doze; without it the box suspended during a long sleep and had to be replugged). The power button becomes a
sleep/wake toggle; holding it no longer shuts the box down, because a shut-down box can only be started again
with the IR remote. A real power-off can't be undone remotely (no wake-on-LAN).

### How it's built, and why

| Part | How |
|---|---|
| Keys and typing | Raw Linux input events written into the box's own "Bluetooth remote" input device through one persistent `adb shell`, one `printf` per press (~0.1 s). Android's `input keyevent` starts a Java process per press: 4–6 s on this box |
| Live picture | [ws-scrcpy](https://github.com/NetrisTV/ws-scrcpy) (built from source in the Docker image), with 1920×1080, 30 fps, 8 Mbit/s defaults instead of 480×480, 24 fps, 0.5 Mbit/s |
| Pointer | The "Bluetooth remote" device is also a mouse, so moves and clicks written into it show Android's real pointer |
| Touch | Sent on the browser's own video connection as ws-scrcpy touch messages, one pointer id per finger |
| Speed | Two open shells on the box (one for your clicks, one for the 5-second status check), apps opened with `am start` (~0.2 s instead of ~1.8 s), status from cheap reads instead of `dumpsys` (1–2 s → ~0.45 s), animations at half length |
| Box link | The server talks to the box over the home network (15 MB/s) rather than Tailscale (2.7 MB/s: the box encrypts in software on a weak CPU). The box's firewall opens only ADB, only for the server's IP *and* MAC. Before trusting that link, the server proves it reaches the same box as over Tailscale (a random token written over Tailscale must read back over the home network), so a look-alike device on the Wi-Fi never gets your keystrokes |
| Security | Password login with lockout (unknown devices share a small budget of attempts, so nobody can lock you out by flooding wrong passwords), signed session cookie (HttpOnly, SameSite=Strict, Secure). Only answers on the addresses in `PUBLIC_ORIGINS`; commands and video must come from the dashboard page itself (blocks CSRF, DNS rebinding, WebSocket hijacking); ws-scrcpy's shell and file browser aren't reachable through it. "Install from a link" only fetches from the public internet (no loopback, home network or Tailscale addresses, checked on every redirect) |

### Firmware

There's no newer official firmware for the Mortal T1, and flashing another box's Allwinner ROM isn't worth it:
the box has **no SD slot and its USB port has no data lines**, so a failed flash can't be recovered. A newer
Android would also be heavier on 2 GB of RAM. The debloated Android 10 is the faster option.

## Using it

- **ADB:** `adb connect <BOX_TS_IP>:8888`. Root: `adb shell su 0 <command>`.
- **Stremio:** with `STREMIO_SERVER_URL` set it uses that machine's streaming server; to switch back, set
  `http://127.0.0.1:11470/` in Stremio's settings (the box's own engine is patched not to seed either).
- **Moonlight:** add your PC by Tailscale or LAN IP, then enter the PIN in Sunshine's web UI. Tip: with
  *Play audio on PC* on, Sunshine leaves your PC's audio output alone and the TV gets a copy.

## When things go wrong

- **Locked out of ADB:** the firewall skips itself if `/sdcard/tvfw-off` exists. Create that file with a file
  manager on the box and reboot.
- **Box not on Tailscale after reboot:** open Tailscale on the TV. It's set as always-on, so this is rare.
- **An app doesn't show on the home screen:** `./scripts/70-fix-launcher.sh`.
- **Live picture frozen:** `adb shell pkill -f scrcpy.Server`, then `docker restart tvbox-remote` on the server.
- **Dashboard can't reach the box:** reserve the box's and the server's IPs in your router; the firewall trusts
  `SERVER_LAN_IP`, and the dashboard falls back to Tailscale if the home address fails.
- **A removed app is needed:** `./scripts/restore-debloat.sh`, or `adb shell cmd package install-existing <package>`.
- **Big APK install hangs:** `adb install-multiple` over slow Wi-Fi can stall; `50-stremio.sh` pushes the files
  first and installs on the box with a `pm` session instead.
- **`/system` full:** the vendor filled it. `40-firewall.sh` deletes four factory-test apps to make room.

## Repo layout

```
config.env.example       addresses, ports, pinned app downloads (copy to config.env)
setup.sh                 runs every step in order
scripts/                 the individual steps (+ restore-debloat.sh)
box/                     debloat list, privacy script, boot firewall, power key, CRT warp daemon, test patterns
stremio/                 patcher, signing container script, on-box installer
server/tvbox-remote/     dashboard (Node, no dependencies) + ws-scrcpy, Docker + CasaOS compose
investigation/           tools used to check the box for malware (see docs/findings.md)
docs/                    findings report, CRT warp design, screenshots
```

## Credits

[FLauncher](https://gitlab.com/flauncher/flauncher), [Tailscale](https://tailscale.com),
[Moonlight](https://moonlight-stream.org) and Google's platform tools are downloaded from their official sources
at pinned versions; [ws-scrcpy](https://github.com/NetrisTV/ws-scrcpy) is built from source in the Docker image.
Indicator lists in `investigation/iocs`: HUMAN Security (BADBOX 2.0), Deepfield, Darktrace (Vo1d).
Stremio is a trademark of its owners; this project isn't affiliated with any of them.

## License

MIT. See [LICENSE](LICENSE).
