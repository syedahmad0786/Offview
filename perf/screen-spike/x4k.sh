#!/bin/bash
Xvfb :21 -screen 0 3840x2160x24 >/dev/null 2>&1 &
sleep 1
export DISPLAY=:21
xterm -geometry 160x50+0+0 -fa 'DejaVu Sans Mono' -fs 15 -title "PowerShell-like terminal" -e bash -c 'while true; do date; ls -la /usr/lib | head -45; ps aux --sort=-%cpu | head -8; sleep 1; done' &
xterm -geometry 120x40+2000+100 -fa 'DejaVu Sans Mono' -fs 15 -title "Static notes" -e bash -c 'cat ../../docs/ARCHITECTURE.md; sleep 100000' &
wait
