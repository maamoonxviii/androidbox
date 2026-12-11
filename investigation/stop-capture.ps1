# Stops the TV box capture and converts it to a pcapng file for analysis.
$out = Join-Path $PSScriptRoot "capture"
pktmon stop
pktmon etl2pcap "$out\tvbox.etl" -o "$out\tvbox.pcapng"
pktmon filter remove | Out-Null
"Capture stopped at $(Get-Date)" | Tee-Object "$out\stopped.txt"
