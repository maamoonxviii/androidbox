"""Summarise TV box traffic from a pktmon pcapng and match it against malware IoC lists.

Usage: python -I analyze.py <capture.pcapng> <ioc_dir> <box_ip>
Pure standard library - no third-party packages.
"""
import collections
import csv
import ipaddress
import os
import re
import struct
import sys

if len(sys.argv) < 4:
    sys.exit(__doc__)
BOX = sys.argv[3]

# Indicators not in the downloaded CSVs (from HUMAN BADBOX/T95 write-ups, Darktrace Vo1d, CSA note).
EXTRA_DOMAINS = {
    "cbphe.com", "cbpheback.com", "ycxrl.com", "dcylog.com", "catmore88.com", "ipmoyu.com",
    "sxim.me", "snakeers.com", "mymoyu.shop", "ishano456.sbs", "xmsae.sbs", "xshaon123.sbs",
}
EXTRA_IPS = {"3.132.75.97"}
DGA_PATTERNS = [re.compile(r"^[a-z]{5}(60b33d7929a|fc975904fc9)\.(com|top|net)$")]
SUSPICIOUS_PORTS = {5555, 7777, 9999, 55520, 55521}


def load_iocs(d):
    domains, ips = set(EXTRA_DOMAINS), set(EXTRA_IPS)
    for name in os.listdir(d):
        with open(os.path.join(d, name), encoding="utf-8", errors="ignore") as f:
            for row in csv.reader(f):
                for cell in row:
                    v = cell.strip().lower().replace("[.]", ".").strip("`")
                    if not v or " " in v:
                        continue
                    try:
                        ipaddress.ip_address(v)
                        ips.add(v)
                    except ValueError:
                        if "." in v and re.fullmatch(r"[a-z0-9.\-*]+", v):
                            domains.add(v.lstrip("*."))
    return domains, ips


def ioc_hit(name, domains):
    name = name.lower().rstrip(".")
    parts = name.split(".")
    for i in range(len(parts) - 1):
        if ".".join(parts[i:]) in domains:
            return ".".join(parts[i:])
    for p in DGA_PATTERNS:
        if p.match(".".join(parts[-2:])):
            return "Vo1d DGA pattern"
    return None


def read_pcapng(path):
    with open(path, "rb") as f:
        data = f.read()
    off, endian, linktypes = 0, "<", {}
    while off + 12 <= len(data):
        btype, blen = struct.unpack_from(endian + "II", data, off)
        if btype == 0x0A0D0D0A:
            endian = "<" if data[off + 8:off + 12] == b"\x4d\x3c\x2b\x1a" else ">"
            btype, blen = struct.unpack_from(endian + "II", data, off)
            linktypes = {}
        if blen < 12:
            break
        body = data[off + 8:off + blen - 4]
        if btype == 1:
            linktypes[len(linktypes)] = struct.unpack_from(endian + "H", body, 0)[0]
        elif btype == 6:
            iface, th, tl, caplen = struct.unpack_from(endian + "IIII", body, 0)
            yield ((th << 32) | tl), linktypes.get(iface, 1), body[20:20 + caplen]
        off += blen


def parse_ip(frame, linktype):
    if linktype == 1:
        if len(frame) < 14:
            return None
        etype, p = struct.unpack_from("!H", frame, 12)[0], 14
        if etype == 0x8100:
            etype, p = struct.unpack_from("!H", frame, 16)[0], 18
        if etype != 0x0800:
            return None
        frame = frame[p:]
    if len(frame) < 20 or frame[0] >> 4 != 4:
        return None
    ihl = (frame[0] & 0xF) * 4
    proto = frame[9]
    src, dst = str(ipaddress.ip_address(frame[12:16])), str(ipaddress.ip_address(frame[16:20]))
    total = struct.unpack_from("!H", frame, 2)[0]
    return src, dst, proto, frame[ihl:total], total


def dns_name(buf, off, depth=0):
    labels = []
    while off < len(buf) and depth < 20:
        n = buf[off]
        if n == 0:
            return ".".join(labels), off + 1
        if n & 0xC0 == 0xC0:
            ptr = struct.unpack_from("!H", buf, off)[0] & 0x3FFF
            return ".".join(labels + [dns_name(buf, ptr, depth + 1)[0]]), off + 2
        labels.append(buf[off + 1:off + 1 + n].decode("ascii", "replace"))
        off += 1 + n
    return ".".join(labels), off


def parse_dns(payload):
    try:
        qd, an = struct.unpack_from("!HH", payload, 4)
        off, qname = 12, None
        for _ in range(qd):
            qname, off = dns_name(payload, off)
            off += 4
        answers = []
        for _ in range(an):
            _, off = dns_name(payload, off)
            rtype, _, _, rdlen = struct.unpack_from("!HHIH", payload, off)
            off += 10
            if rtype == 1 and rdlen == 4:
                answers.append(str(ipaddress.ip_address(payload[off:off + 4])))
            off += rdlen
        return qname, answers
    except Exception:
        return None, []


def tls_sni(payload):
    try:
        if payload[0] != 0x16 or payload[5] != 0x01:
            return None
        p = 43
        p += 1 + payload[p]
        p += 2 + struct.unpack_from("!H", payload, p)[0]
        p += 1 + payload[p]
        end = p + 2 + struct.unpack_from("!H", payload, p)[0]
        p += 2
        while p + 4 <= end:
            etype, elen = struct.unpack_from("!HH", payload, p)
            if etype == 0:
                n = struct.unpack_from("!H", payload, p + 7)[0]
                return payload[p + 9:p + 9 + n].decode("ascii", "replace")
            p += 4 + elen
    except Exception:
        return None


def main():
    pcap, iocdir = sys.argv[1], sys.argv[2]
    domains, bad_ips = load_iocs(iocdir)
    queries = collections.Counter()
    ip_to_name = {}
    flows = collections.defaultdict(lambda: [0, 0])  # (proto, ip, port) -> [packets, bytes]
    names_seen = collections.defaultdict(set)  # name -> how seen
    seen_pkts = set()
    t0 = t1 = None
    for ts, lt, frame in read_pcapng(pcap):
        r = parse_ip(frame, lt)
        if not r:
            continue
        src, dst, proto, l4, total = r
        if BOX not in (src, dst):
            continue
        key = (frame[-64:], ts // 1000)  # pktmon logs each packet at several components
        if key in seen_pkts:
            continue
        seen_pkts.add(key)
        t0 = ts if t0 is None else min(t0, ts)
        t1 = ts if t1 is None else max(t1, ts)
        if proto not in (6, 17) or len(l4) < 8:
            continue
        sport, dport = struct.unpack_from("!HH", l4, 0)
        payload = l4[8:] if proto == 17 else l4[(l4[12] >> 4) * 4:]
        if proto == 17 and 53 in (sport, dport):
            q, ans = parse_dns(payload)
            if q:
                if dport == 53:
                    queries[q.lower()] += 1
                    names_seen[q.lower()].add("dns")
                for a in ans:
                    ip_to_name.setdefault(a, q.lower())
            continue
        remote, rport = (dst, dport) if src == BOX else (src, sport)
        if ipaddress.ip_address(remote).is_private or ipaddress.ip_address(remote).is_multicast:
            continue
        f = flows[("TCP" if proto == 6 else "UDP", remote, rport)]
        f[0] += 1
        f[1] += total
        if proto == 6 and src == BOX and payload:
            sni = tls_sni(payload)
            if sni:
                names_seen[sni.lower()].add("tls")
                ip_to_name.setdefault(remote, sni.lower())
            m = re.search(rb"\r\nHost: ([^\r\n]+)", payload[:2048])
            if m and payload[:8].split(b" ")[0] in (b"GET", b"POST", b"PUT", b"HEAD", b"CONNECT"):
                h = m.group(1).decode("ascii", "replace").split(":")[0].lower()
                names_seen[h].add("http")
                first = payload.split(b"\r\n", 1)[0].decode("ascii", "replace")
                names_seen[h].add("req: " + first[:150])

    dur = (t1 - t0) / 1e6 if t0 else 0  # pktmon timestamps are microseconds
    print(f"Unique packets: {len(seen_pkts)}   span: {dur/60:.1f} min\n")

    print("=== IOC MATCHES ===")
    hits = 0
    for n in sorted(set(queries) | set(names_seen)):
        h = ioc_hit(n, domains)
        if h:
            hits += 1
            print(f"  DOMAIN {n}  (matches {h})  queries={queries.get(n, 0)}")
    for (proto, ip, port), (pk, by) in flows.items():
        if ip in bad_ips:
            hits += 1
            print(f"  IP {ip}:{port}/{proto}  ({ip_to_name.get(ip, '?')})  pkts={pk} bytes={by}")
        if port in SUSPICIOUS_PORTS:
            print(f"  NOTE unusual port {ip}:{port}/{proto} ({ip_to_name.get(ip, '?')}) pkts={pk} bytes={by}")
    print(f"  total IoC hits: {hits}\n")

    print("=== DNS LOOKUPS (name, count) ===")
    for q, c in queries.most_common():
        print(f"  {c:5d}  {q}")
    print("\n=== OTHER NAMES (TLS SNI / HTTP Host) ===")
    for n, how in sorted(names_seen.items()):
        if how != {"dns"}:
            print(f"  {n}  {sorted(how)}")
    print("\n=== CONNECTIONS (by bytes) ===")
    for (proto, ip, port), (pk, by) in sorted(flows.items(), key=lambda x: -x[1][1]):
        print(f"  {proto} {ip}:{port:<6} {ip_to_name.get(ip, '?'):45s} pkts={pk:<6} bytes={by}")


if __name__ == "__main__":
    main()
