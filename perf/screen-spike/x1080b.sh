#!/bin/bash
Xvfb :24 -screen 0 1920x1080x24 >/dev/null 2>&1 &
sleep 1
export DISPLAY=:24
xfwm4 --replace >/dev/null 2>&1 &
sleep 1
xterm -geometry 200x55+0+0 -fa 'DejaVu Sans Mono' -fs 12 -title "Busy terminal" -e bash -c 'while :; do ls -laR /usr/share | head -3000; done' &
wait
