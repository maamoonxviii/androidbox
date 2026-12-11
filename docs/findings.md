# Is the box spyware? Investigation of the Mortal T1

Investigated November 2026, after Linus Tech Tips covered pre-infected Android TV boxes
(BADBOX / BADBOX 2.0, the T95 case).

## Verdict

**I found no spyware or known malware.** The firmware is insecure and dishonest about its specs,
but nothing on it matches the known malware families, and nothing on it was talking to known
malicious servers.

## The device

| | Claimed | Actual |
|---|---|---|
| Android | 14 (fingerprint spoofs `google/walley`) | **10** (SDK 29), security patch **2019-12-05** |
| Chip | | Allwinner H616/H618 (`sun50iw9p1`), 32-bit userspace |
| RAM / storage | | about 2 GB / 3.9 GB `/data` |
| Build | | `userdebug`, **test-keys**, SELinux **permissive**, no dm-verity |
| USB | | power only, no data lines |

## Checks performed

| Check | Result |
|---|---|
| BADBOX / T95 indicators (`/data/system/Corejava`, `/data/system/shared_prefs`) | Not present |
| Vo1d indicators (`/system/xbin/vo1d`, `wd`, `debuggerd_real`, `install-recovery.sh`) | Not present |
| Core framework (Triada-style tampering): `framework.jar`, `services.jar`, `libandroid_runtime.so`, `app_process32` | No known malicious domains, only standard loaders |
| Every domain in suspicious system APKs vs about 950 known BADBOX 2.0 domains + IPs ([iocs](../investigation/iocs)) | No matches |
| Live network connections | Only Google services (and AnyDesk, installed on purpose) |
| Play Store (`Tubesky.apk`) | Genuine, signed by Google |

## Suspicious-looking parts, and what they really are

- **`/system/bin/qw`** is a root daemon started at boot. It's Koush's open-source *Superuser*
  `su --daemon`, renamed. Together with `/system/xbin/su` (setuid, shell group) it makes the box
  **pre-rooted** for the ADB shell. That's a security weakness, not spyware.
- **`com.amedia.player`** (`app-release.apk`) runs with system privileges and its code is packed
  with Qihoo **Jiagu**. I dumped the decrypted code from memory: it's an **anti-clone lock**. Its
  native `checkSys` reads the CPU serial number and model, and if they don't match it disables
  Netflix, the Play Store and TV Settings and reboots. It has no network code. (Removed.)
- **`com.android.syslock`** (`Mdensity.apk`) sets the display density at boot. It's part of the
  spec faking. (Removed.)
- **`com.softwinner.update`** keeps a websocket to `ws.bigbigcloud.cn` and can **install apps
  silently**. It's probably the vendor's update service, but it's a remote-install channel. (Removed.)
- **`com.example.a` / `ProductTest`, `Aging`, `DragonBox`, `DragonAgingTV`** are factory test
  tools. (Removed, and the last four deleted from `/system`.)
- **`awlogd` / `kmsgd`** are vendor services that write all system logs to `/data/media/awlog`,
  which had reached 275 MB. (Disabled, logs deleted.)

## Real risks found (and fixed)

1. **ADB open on the network at port 8888 with no authorization, plus root.** Anyone on the
   Wi-Fi could fully control the box. *Fixed:* the boot firewall allows ADB through Tailscale only.
2. A silent remote-install updater pointing at a vendor server. *Removed.*
3. A stray audio-service debug port (TCP 14035) listening on all interfaces. *Blocked by the firewall.*
4. Android 10 with a 2019 patch level has years of unfixed vulnerabilities. *Can't be fixed.*
   Treat the box as untrusted: keep it off important accounts, and ideally on a guest network.

## How it was done

The scripts are in [`investigation/`](../investigation):

- `analyze.py`: parses a pcapng capture of the box's traffic and matches DNS/SNI/IPs against the IoC lists.
- `start-capture.ps1` / `stop-capture.ps1`: Windows `pktmon` capture, run as admin. Note that
  filtering by IP on a Wi-Fi Direct (Mobile Hotspot) adapter captures nothing, so capture unfiltered.
- `box-scripts/apkstrings.py`: pulls URLs, domains and risky API hints out of APKs.
- `box-scripts/procs.sh`, `net.sh`, `amedia.sh`, `memdump.sh`: run on the box as root, for
  process origins, sockets per process, the packed app's data, and memory regions.
  `memdump.sh` hits a 32-bit shell arithmetic limit on this box; compute the addresses on the PC instead.

IoC sources: HUMAN Security BADBOX 2.0 domain list, Deepfield "ipmoyu" BADBOX report (2026),
Darktrace Vo1d write-up, and HUMAN BADBOX/T95 C2 domains.
