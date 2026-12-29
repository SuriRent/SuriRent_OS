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
  --bootappend-live "boot=live components quiet splash username=suri hostname=surirent-os persistence" \
  --apt-recommends false \
  --security true \
  --updates true

# Eigen boot-menu met SuriRent-logo (syslinux en grub gebruiken een splash.png)
LOGO=../desktop/assets/surirent-logo.png
mkdir -p config/bootloaders
cp -r /usr/share/live/build/bootloaders/* config/bootloaders/
convert -size 640x480 xc:'#ff7a1a' \( "$LOGO" -resize 320x320 \) -gravity center -composite config/bootloaders/isolinux/splash.png
convert -size 640x480 xc:'#ff7a1a' \( "$LOGO" -resize 320x320 \) -gravity center -composite config/bootloaders/grub-pc/splash.png || true
cp "$LOGO" config/includes.chroot/usr/share/plymouth/themes/surirent/logo.png

chmod +x config/hooks/live/*.hook.chroot

lb build 2>&1 | tee build.log

ls -lh ./*.iso
