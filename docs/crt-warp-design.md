# CRT warp: whole-screen geometry correction (design)

Status: **built and working (2026-11-14)**: `box/crtwarp` (daemon) + dashboard *Bend the picture*.
Measured on the box: moving 50 fps video comes through at about 45 fps with bending on (the GPU copy of the
screen is the limit: GPU already at its top 600 MHz; render 1280x720 + capture 1024x576 were the best of the
sizes tried). Not started at boot yet. Remote, keys and touch keep working while it's on.

The design below is what was built (`box/crtwarp`, dashboard System → Screen → *Bend the picture*).

## Goal

The box drives a 1998 JVC C-JT14EP 14" CRT (4:3, PAL 576i50) through an HDMI-to-SCART converter. The tube
is slightly crooked (rotated) and its edges bow. The box can only place the picture as a straight,
centred rectangle, so the picture can't be lined up with the tube.

Shape the picture **like editing a photo**:

- drag each of the **four corners freely** (perspective / distort), which also covers small rotations;
- **bend each edge** (top, bottom, left, right) so the picture follows the tube's bowed edges and fills
  it exactly, with nothing cut off and no gaps. The bowing isn't hidden: the picture fits the curved
  shape as it is;
- live feedback on the TV while adjusting, from the existing phone dashboard;
- everything for the whole screen: home screen, Moonlight (PC streaming), Stremio, VLC.

Nothing existing does this: projector keystone apps only drive projector hardware, overlay apps can't
reshape what's underneath, and this chip's display engine has no keystone/warp unit (checked:
`/sys/class/disp/disp/attr/` only has enhance/colour controls; no KSC device). So it has to be built.

## Hard facts about the box (verified)

- **Mortal T1**: Allwinner H616/H618 (sun50iw9p1), Mali-G31 GPU, real Android 10 (claims 14),
  userdebug/test-keys, SELinux permissive, root via `/system/xbin/su` from the adb shell.
- **Access**: `adb -s <BOX_TS_IP>:8888` (Tailscale) or `<BOX_LAN_IP>:8888` (LAN), no auth.
  USB is power-only and there is **no SD slot: never reflash or touch boot/system partitions in a way
  that can brick it** (unrecoverable). Pushing files under `/data` and `/system` (remount) is fine.
- **Output**: HDMI mode 9 = 1080p 50 Hz. Changing the mode can cause "no signal" on the converter, so
  **never change the output mode**. 576p50 gives no signal.
- **Interface**: `wm size 1024x576`, `wm density 160` (the "Largest" setting).
- **Current placement tools** (keep working; the warp should replace them while active):
  - hardware picture size: `service call display_output 18 i32 0 i32 <h%> i32 <v%>`, 50-100 (clamped),
    centred, saved for the bootloader; read with code 16;
  - per-edge trim: `wm overscan l,t,r,b` (1 unit moves an edge 2 px of the 1024x576 interface);
    negative values do nothing useful.
- **Working setup** is saved as the dashboard preset "CRT TV preset" (1080p50, 93% x 95%, Largest UI).
  Keep every screen change reversible: a wrong output mode leaves the TV without a picture.
- **Video apps**: VLC 3.6.5, Moonlight (com.limelight, *Stretch video* on), Stremio (patched, no seeding).
  `ws-scrcpy` on the server streams the screen to the dashboard and sends touch; it captures display 0's
  layer stack.

## Architecture

A small **root daemon** started with `app_process` (like the scrcpy server, no APK/launcher needed),
using hidden `SurfaceControl` APIs:

1. **Capture**: create a virtual display (`SurfaceControl.createDisplay`) on **layer stack 0** (where
   all apps compose) at the output resolution (1920x1080), rendering into a `SurfaceTexture`.
2. **Present**: create our own layer in a **separate layer stack** (e.g. 1000) and point the physical
   display at that stack (`SurfaceControl.setDisplayLayerStack` on the built-in display token). Apps
   keep thinking they're on display 0, so **remote keys, touch and ws-scrcpy keep working unchanged**
   (scrcpy will show the unwarped picture, which is fine and even useful).
3. **Warp**: each frame, draw the captured texture onto a mesh (OpenGL ES, e.g. 32x18 grid) whose
   vertices come from the current geometry: a homography for the 4 corners, plus a per-edge bow
   (quadratic/cosine falloff toward the centre), optional fine mesh points later. Black outside.
   Bilinear filtering; consider rendering the capture slightly larger than the output for sharpness.
4. **Control**: geometry stored as JSON (e.g. `/data/local/tmp/crtwarp.json`); the daemon watches it or
   listens on a local socket. The dashboard server (Node, talks to the box over adb) writes it.
5. **Safety**:
   - on exit, crash or `/sdcard/crtwarp-off`, restore the physical display to layer stack 0;
     a watchdog/`trap` makes sure a dead daemon never leaves a black screen;
   - one command to fully disable and remove it; start at boot only after it's proven stable
     (init `.rc` like the existing `/system/etc/init/tvfw.rc`, or the dashboard starts it);
   - while active, set the hardware size to 100% and reset overscan (the warp does all placement);
     put the previous values back when it's turned off.

Alternatives if step 2 isn't possible on this build: run apps on a virtual display and present it
warped (input routing then has to be rebuilt; much more work), or a warp inside Moonlight only
(open-source fork; covers just PC streaming).

**Things to check early**: whether `setDisplayLayerStack` on the physical display works on this
Android 10 / Allwinner HWC; GPU cost at 1080p50 on the Mali-G31 (video goes from a hardware overlay to
GPU composition); latency (target about one frame, 20 ms); DRM-protected video will show black
(acceptable here: Moonlight, Stremio and VLC are fine).

## Dashboard (existing app in `server/tvbox-remote/dash`)

Add a **Warp** mode to System → Screen, next to the existing drag-to-fit frame:

- a canvas showing the full output with the warped outline; **4 corner handles** drag freely
  (photo-editor perspective), **4 edge-midpoint handles** set each edge's bow in/out, and a rotate
  handle or slider;
- fine controls: per-corner arrow nudges (keyboard arrows too, Shift for bigger steps), numeric
  values, "reset to rectangle";
- the TV follows live while dragging (one request in flight, always ending on the latest values;
  that pattern is already used by `sendPlacement()` in `public/app.js`);
- **test pattern**: existing Show/Hide button (VLC playing `assets/crt-test.mp4`, set to fill).
  Even better: the daemon draws the pattern itself, so it's always exactly full-frame;
- turn warp on/off, and save it into the **CRT TV preset** (presets live in
  `<SERVER_DIR>/data/screen-presets.json` on the server; extend `savePreset`/`applyPreset` in `server.js`);
- keep the existing style (the dashboard has its own look; match it).

## Building

`box/crtwarp/build.sh` compiles the daemon with `javac` + `d8` into a `classes.dex` jar (no Gradle): it needs a
JDK and an Android SDK with an API 34 `android.jar` and build-tools. Hidden APIs are called by reflection, as
scrcpy does. The dashboard ships the result as `server/tvbox-remote/dash/assets/crtwarp.jar` and pushes it to
the box; `scripts/60-dashboard.sh` deploys the dashboard.
