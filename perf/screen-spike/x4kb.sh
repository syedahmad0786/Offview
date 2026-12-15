#!/bin/bash
Xvfb :23 -screen 0 3840x2160x24 >/dev/null 2>&1 &
sleep 1
export DISPLAY=:23
xfwm4 --replace >/dev/null 2>&1 &
sleep 1
xterm -geometry 400x110+0+0 -fa 'DejaVu Sans Mono' -fs 12 -title "Busy terminal" -e bash -c 'while :; do ls -laR /usr/share | head -3000; done' &
wait
