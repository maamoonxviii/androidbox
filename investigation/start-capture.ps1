# Records traffic on all adapters (no filter - the IP filter dropped hotspot packets).
# analyze.py keeps only the TV box's traffic (pass the box's IP to it).
$out = Join-Path $PSScriptRoot "capture"
New-Item -ItemType Directory -Force $out | Out-Null
pktmon stop 2>$null | Out-Null
pktmon filter remove | Out-Null
Remove-Item "$out\tvbox.*" -ErrorAction SilentlyContinue
pktmon start --capture --pkt-size 0 --file-size 1024 -f "$out\tvbox.etl"
"Capture started at $(Get-Date)" | Tee-Object "$out\started.txt"
