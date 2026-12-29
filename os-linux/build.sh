#!/bin/bash
# Bouwt de SuriRent OS live-ISO. Draait als root in een Debian bookworm-omgeving.
# Verwacht dat de Linux-build van de Launcher al in config/includes.chroot/opt/surirent staat.
set -euo pipefail
cd "$(dirname "$0")"

apt-get update
apt-get install -y --no-install-recommends live-build debootstrap squashfs-tools xorriso syslinux syslinux-utils \
  isolinux mtools dosfstools grub-pc-bin grub-efi-amd64-bin grub-common imagemagick ca-certificates

lb clean --purge || true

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
  --linux-flavours amd64 \
  --bootappend-live "boot=live components username=suri hostname=surirent-os nomodeset loglevel=4 systemd.show_status=1" \
  --apt-recommends false \
  --security true \
  --updates true

# Eigen boot-menu met SuriRent-logo (syslinux en grub gebruiken een splash.png)
LOGO=../desktop/assets/surirent-logo.png
mkdir -p config/bootloaders
cp -r /usr/share/live/build/bootloaders/* config/bootloaders/
# Het logo heeft witte hoeken buiten de afgeronde tegel: die worden transparant gemaakt
W=$(identify -format %w "$LOGO"); H=$(identify -format %h "$LOGO")
convert "$LOGO" -alpha set -fuzz 12% -fill none \
  -floodfill +0+0 white -floodfill +$((W-1))+0 white \
  -floodfill +0+$((H-1)) white -floodfill +$((W-1))+$((H-1)) white \
  -channel A -morphology Erode Disk:1 +channel logo-clean.png
for f in isolinux grub-pc grub-efi; do
  [ -d config/bootloaders/$f ] || continue
  convert -size 640x480 xc:'#17120e' \( logo-clean.png -resize 150x150 \) -gravity north -geometry +0+70 -composite \
    -strip PNG24:config/bootloaders/$f/splash.png
done
convert -size 1024x768 xc:'#17120e' \( logo-clean.png -resize 300x300 \) -gravity center -composite -strip PNG24:config/includes.chroot/usr/share/plymouth/themes/surirent/bg.png
convert logo-clean.png -resize 256x256 PNG32:config/includes.chroot/usr/share/plymouth/themes/surirent/logo.png

chmod +x config/hooks/live/*.hook.chroot

lb build 2>&1 | tee build.log

ls -lh ./*.iso
