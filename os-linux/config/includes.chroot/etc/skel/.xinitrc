#!/bin/sh
xset s off
xset -dpms
xset s noblank
xsetroot -solid '#ff7a1a'
openbox &
# De Launcher start zichzelf opnieuw als hij sluit of crasht.
while true; do
  /opt/surirent/surirent-launcher
  sleep 2
done
