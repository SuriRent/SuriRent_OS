# SuriRent OS-image (Windows 11 kiosk)

Bouwt een eigen installatie-ISO die Windows 11 Pro zonder vragen installeert, daarna de SuriRent Launcher en apps
installeert en de Launcher als scherm start.

1. Download een officiële Windows 11-ISO (Nederlands, x64) van Microsoft.
2. Installeer de Windows ADK (alleen *Deployment Tools*).
3. Als beheerder: `.\build-iso.ps1 -SourceIso C:\iso\Win11.iso -OutIso C:\iso\SuriRent-OS.iso`
4. Zet de ISO op USB (Rufus) of in een virtuele machine en start ervan.

Let op:
- De installatie **wist schijf 0** volledig.
- Het apparaat heeft internet nodig; de apps worden bij de eerste start van `live` (SuriRent/App) gedownload.
- Kioskaccount `SuriRent` met een vast wachtwoord in `autounattend.xml`: wijzig dit voor uitlevering.
- Een geldige Windows-licentie per apparaat is vereist.
- Logbestand na installatie: `C:\SuriRent\install.log`. Sneltoets Ctrl+Alt+Del → Taakbeheer → Nieuwe taak `explorer.exe` geeft het bureaublad terug voor onderhoud.
- Branding: `build-iso.ps1` zet (alleen als beheerder gestart) de SuriRent-achtergrond in het installatiescherm. Na installatie krijgen bureaublad en vergrendelscherm dezelfde achtergrond.
- Bootlogo: het Windows-logo/spinner wordt alleen verborgen op Enterprise/IoT (Client-EmbeddedBootExp). Een eigen SuriRent-logo bij het opstarten kan alleen via de firmware (UEFI) van het apparaat.
- Nog niet gedaan: volledig eigen installatieprogramma (WinPE).
