#!/bin/sh
LOG="$HOME/surirent-launcher.log"
xset s off
xset -dpms
xset s noblank
xsetroot -solid '#17120e'
openbox &
# De Launcher start zichzelf opnieuw als hij sluit of crasht.
while true; do
  echo "== start $(date)" >> "$LOG"
  /opt/surirent/surirent-launcher --no-sandbox --disable-gpu --disable-dev-shm-usage --enable-logging=stderr >> "$LOG" 2>&1
  # Zichtbare foutmelding als de launcher stopt (voor foutopsporing)
  xterm -fa Monospace -fs 11 -e "tail -n 40 $LOG; sleep 8" &
  sleep 3
done
