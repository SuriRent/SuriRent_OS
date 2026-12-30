#!/bin/bash
# Bouwt de SuriRent OS live-ISO. Draait als root in een Debian bookworm-omgeving.
# Verwacht dat de Linux-build van de Launcher al in config/includes.chroot/opt/surirent staat.
set -euo pipefail
cd "$(dirname "$0")"

apt-get update
apt-get install -y --no-install-recommends live-build debootstrap squashfs-tools xorriso syslinux syslinux-utils \
  isolinux mtools dosfstools grub-pc-bin grub-efi-amd64-bin grub-common imagemagick ca-certificates

lb clean --purge || true

# Stil opstarten: geen kernel- of systemd-tekst, alleen het opstartbeeld
lb config \
  --distribution bookworm \
  --architectures amd64 \
  --binary-images iso-hybrid \
  --bootloaders "syslinux,grub-efi" \
  --debian-installer none \
  --archive-areas "main contrib non-free non-free-firmware" \
  --iso-application "SuriRent OS" \
  --iso-volume "SURIRENT_OS" \
  --iso-publisher "SuriRent" \
  --linux-flavours surface \
  --linux-packages "linux-image" \
  --debootstrap-options "--include=ca-certificates,gnupg,apt-transport-https" \
  --bootappend-live "boot=live components persistence username=suri hostname=surirent-os quiet splash loglevel=0 systemd.show_status=false rd.systemd.show_status=false vt.global_cursor_default=0 plymouth.ignore-serial-consoles i915.fastboot=1" \
  --apt-recommends false \
  --security true \
  --updates true

BOOT=assets/boot.png
THEME=config/includes.chroot/usr/share/plymouth/themes/surirent

# Opstartbeeld zonder de ingebakken laadbalk (die tekent plymouth zelf, zodat hij echt laadt)
convert "$BOOT" -fill '#0b0b0c' -draw 'rectangle 498,678 1172,730' bg-clean.png
cp bg-clean.png "$THEME/bg.png"
convert -size 650x29 xc:none -fill '#2b2b2f' -draw 'roundrectangle 0,0 649,28 14,14' \
  -fill none -stroke '#6a6a70' -strokewidth 2 -draw 'roundrectangle 1,1 648,27 13,13' "$THEME/track.png"
convert -size 650x29 gradient:'#ffa21a-#ff4d00' \
  \( -size 650x29 xc:none -fill white -draw 'roundrectangle 0,0 649,28 14,14' \) \
  -compose DstIn -composite "$THEME/fill.png"
rm -f "$THEME/logo.png"
# Laatste beeld van het opstarten, getoond door X tot de Launcher klaar is (geen zwart scherm)
mkdir -p config/includes.chroot/usr/share/surirent
convert "$THEME/fill.png" -resize 630x29! fill-end.png
convert bg-clean.png "$THEME/track.png" -geometry +510+690 -composite fill-end.png -geometry +510+690 -composite \
  -strip PNG24:config/includes.chroot/usr/share/surirent/boot-end.png

# Boot-menu's (GRUB-EFI en syslinux): zelfde beeld als achtergrond, menu verborgen, direct starten
mkdir -p config/bootloaders
cp -r /usr/share/live/build/bootloaders/* config/bootloaders/
for f in isolinux grub-pc grub-efi; do
  [ -d config/bootloaders/$f ] || continue
  if [ "$f" = isolinux ]; then
    convert bg-clean.png -resize 640x480 -background '#0b0b0c' -gravity center -extent 640x480 -strip PNG24:config/bootloaders/$f/splash.png
  else
    convert bg-clean.png -resize 1920x1080^ -gravity center -extent 1920x1080 -strip PNG24:config/bootloaders/$f/splash.png
  fi
done
for f in grub-pc grub-efi; do
  [ -d config/bootloaders/$f ] || continue
  sed -i -E '/^\s*set\s+theme=/d' config/bootloaders/$f/*.cfg
  cat >> config/bootloaders/$f/grub.cfg <<'EOF'

insmod all_video
insmod png
insmod gfxterm
loadfont unicode
set gfxmode=auto
set gfxpayload=keep
terminal_output gfxterm
background_image /boot/grub/splash.png
set color_normal=black/black
set color_highlight=black/black
set timeout=0
set timeout_style=hidden
set default=0
EOF
done
if [ -d config/bootloaders/isolinux ]; then
  sed -i -E 's/^(\s*)timeout\s+[0-9]+/\1timeout 1/I' config/bootloaders/isolinux/*.cfg config/bootloaders/syslinux_common/*.cfg
  printf '\nMENU HIDDEN\nTIMEOUT 1\nPROMPT 0\n' >> config/bootloaders/isolinux/isolinux.cfg
fi
echo "---- bootloader-bestanden"; find config/bootloaders -type f | sort
for f in config/bootloaders/grub-pc/grub.cfg config/bootloaders/grub-pc/config.cfg config/bootloaders/grub-pc/theme.cfg config/bootloaders/isolinux/isolinux.cfg; do echo "---- $f"; cat "$f" || true; done

chmod +x config/hooks/live/*.hook.chroot

lb build 2>&1 | tee build.log

ls -lh ./*.iso
