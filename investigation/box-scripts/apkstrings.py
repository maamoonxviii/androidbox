"""Pull URLs/domains/IPs and risky API hints out of APKs (dex string tables) and match them to IoC lists.

Usage: python -I apkstrings.py <ioc_dir> <apk> [<apk> ...]
"""
import os
import re
import sys
import zipfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

URL = re.compile(rb"(?:https?|wss?|ftp)://[\x21-\x7e]{4,200}")
DOMAIN = re.compile(rb"\b(?:[a-z0-9-]{1,63}\.)+(?:com|cn|net|org|top|xyz|io|me|cc|vip|info|site|online|space|work|sbs|shop|tv|biz|club|ru|hk|in)\b", re.I)
IP = re.compile(rb"\b(?:\d{1,3}\.){3}\d{1,3}\b")
HINTS = {
    "dynamic code loading": rb"Ldalvik/system/(DexClassLoader|PathClassLoader|InMemoryDexClassLoader)",
    "silent install": rb"(pm install|installPackage|PackageInstaller\$Session)",
    "shell exec": rb"Ljava/lang/Runtime;->exec|ProcessBuilder",
    "su/root": rb"(/system/xbin/su|\bsu -c\b|superuser)",
    "proxy/socks": rb"(socks5|SOCKS|ProxySelector|residential)",
    "hidden webview": rb"(WebView.*setVisibility|addJavascriptInterface)",
    "accessibility": rb"AccessibilityService",
    "device admin": rb"DeviceAdminReceiver",
    "boot receiver": rb"BOOT_COMPLETED",
}
NOISE = re.compile(r"(android\.com|google\.|googleapis|gstatic|w3\.org|apache\.org|schemas\.|xmlpull|java\.com|oracle\.com|ietf\.org|openxmlformats|adobe\.com|ns\.|example\.com|jetbrains|kotlinlang|github\.com/square|mozilla\.org|unicode\.org)", re.I)


def load_iocs(d):
    import csv
    out = set()
    for n in os.listdir(d):
        for row in csv.reader(open(os.path.join(d, n), encoding="utf-8", errors="ignore")):
            for c in row:
                c = c.strip().lower().replace("[.]", ".")
                if c and " " not in c and "." in c:
                    out.add(c)
    out |= {"cbphe.com", "cbpheback.com", "ycxrl.com", "dcylog.com", "catmore88.com", "ipmoyu.com", "sxim.me", "snakeers.com"}
    return out


def main():
    iocs = load_iocs(sys.argv[1])
    for apk in sys.argv[2:]:
        print(f"\n######## {os.path.basename(apk)}")
        try:
            z = zipfile.ZipFile(apk)
        except Exception as e:
            print("  not a zip:", e)
            continue
        blob = b"".join(z.read(n) for n in z.namelist() if n.endswith((".dex", ".so", ".json", ".xml", ".properties", ".txt")) or n.startswith("assets/"))
        names = [n for n in z.namelist() if n.startswith(("assets/", "lib/")) or n.endswith(".dex")]
        print("  dex/assets/libs:", ", ".join(names[:25]), "..." if len(names) > 25 else "")
        hosts = set()
        for m in URL.findall(blob) + DOMAIN.findall(blob):
            s = m.decode("ascii", "ignore")
            if not NOISE.search(s):
                hosts.add(s[:120])
        ips = {m.decode() for m in IP.findall(blob) if not m.startswith((b"0.", b"1.", b"2.", b"127.", b"255.", b"10.", b"192.168."))}
        for s in sorted(hosts):
            h = re.sub(r"^[a-z]+://", "", s.lower()).split("/")[0].split(":")[0]
            parts = h.split(".")
            hit = next((".".join(parts[i:]) for i in range(len(parts) - 1) if ".".join(parts[i:]) in iocs), None)
            print(f"  {'!!IOC ' + hit + ' ' if hit else ''}{s}")
        if ips:
            print("  IPs:", ", ".join(sorted(ips)[:30]))
        found = [k for k, p in HINTS.items() if re.search(p, blob)]
        print("  capabilities:", ", ".join(found) or "none of note")


if __name__ == "__main__":
    main()
