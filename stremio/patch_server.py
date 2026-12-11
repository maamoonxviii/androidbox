"""Patch Stremio's bundled streaming server (assets/server.js) so it never uploads/seeds.

Usage: python -I patch_server.py <stremio base.apk> <output server.js>

Three edits to Stremio's torrent-stream fork (verified on Stremio Android 1.6.12, server 4.20.8):
  1. upload slots forced to 0 (no regular unchokes),
  2. the rechoke loop only ever chokes peers (no optimistic unchoke),
  3. the piece-request handler refuses every request, so no data is ever sent.
Each pattern must match exactly once, otherwise the script stops: a newer Stremio
probably changed the code and the patterns need a fresh look.
"""
import sys
import zipfile

PATCHES = [
    ('rechokeSlots=!1===opts.uploads||0===opts.uploads?0:+opts.uploads||5', 'rechokeSlots=0'),
    ('peer.isChoked?peer.wire.choke():peer.wire.unchoke()', 'peer.wire.amChoking||peer.wire.choke()'),
    ('wire.on("request",(function(index,offset,length,cb){',
     'wire.on("request",(function(index,offset,length,cb){return cb(new Error("uploads disabled"));'),
]


def main():
    apk, out = sys.argv[1], sys.argv[2]
    raw = zipfile.ZipFile(apk).read("assets/server.js")
    src = raw.decode("utf-8")  # strict: fail rather than silently mangle bytes
    for old, new in PATCHES:
        n = src.count(old)
        if n != 1:
            sys.exit(f"Pattern found {n} times (expected 1): {old[:60]}...")
        src = src.replace(old, new)
    with open(out, "w", encoding="utf-8", newline="") as f:
        f.write(src)
    print(f"Patched server.js written to {out} ({len(raw)} -> {len(src.encode())} bytes)")


if __name__ == "__main__":
    main()
