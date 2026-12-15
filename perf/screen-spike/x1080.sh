#!/bin/bash
Xvfb :22 -screen 0 1920x1080x24 >/dev/null 2>&1 &
sleep 1
export DISPLAY=:22
xfwm4 --replace >/dev/null 2>&1 &
xterm -geometry 110x40+0+0 -fa 'DejaVu Sans Mono' -fs 10 -title "PowerShell-like terminal" -e bash -c 'while true; do date; ls -la /usr/lib | head -30; ps aux --sort=-%cpu | head -6; sleep 1; done' &
xterm -geometry 90x40+1000+50 -fa 'DejaVu Sans Mono' -fs 10 -title "Static notes" -e bash -c 'cat ../../docs/ARCHITECTURE.md; sleep 100000' &
wait
