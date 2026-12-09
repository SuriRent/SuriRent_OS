# SuriRent-kioskapps voor Android

Aparte native Android WebView-app voor `https://app.surirent.sr/kiosk/huurder`.
Package: `sr.surirent.tenant`; versie 1.0.0; Android 7.0 of nieuwer.
De app heeft dezelfde oranje huurder-branding als de huurders-EXE en eigen opslag.

De aparte variant **SuriRent Klantenscherm** opent
`https://app.surirent.sr/klantenscherm`, met het monitor-/klanticoon van de
klantenscherm-EXE. Package: `sr.surirent.customerdisplay`; versie 1.0.0.
De apps kunnen naast elkaar worden geinstalleerd en delen geen appopslag.
Koppel het klantenscherm via de QR-code van de kassa; cameratoestemming en
blijvende browseropslag zijn daarvoor beschikbaar.

De kiosk opent beeldvullend en houdt het scherm aan. NFC-tag-ID's worden via het
bestaande `apk-nfc-tag`-event aan de huurderskiosk doorgegeven. QR-camera's vragen
Android-cameratoestemming. Bestanden kiezen en HTTPS-betaalvensters blijven
beschikbaar. HTTP, onveilige TLS-verbindingen en native externe protocollen zijn
geblokkeerd; de app heeft geen JavaScript-interface naar native functies.

Dit is geen vergrendeling van Android. Gebruik **Scherm vastzetten** met een
apparaat-PIN of beheerd Android-kioskbeleid om Home en andere apps te beperken.
Terug sluit eerst een betaalvenster, navigeert terug of vraagt om de app te sluiten.
Er is geen vier-Esc-bediening zoals bij de Windows-app.

## Bouwen

Gebruik Java 17, Gradle 8.11.1 en Android SDK platform 35. Stel `JAVA_HOME`,
`ANDROID_HOME`, `SURIRENT_ANDROID_KEYSTORE` en `SURIRENT_ANDROID_KEY_PASSWORD` in.
De releasekeystore gebruikt alias `surirent-tenant`. Bewaar de sleutel en het
wachtwoord buiten de repository; dezelfde sleutel is vereist voor APK-updates.

```powershell
Set-Location android
.\gradlew.bat assembleTenantRelease lintTenantRelease --no-daemon
```

De ondertekende huurders-APK staat in
`app\build\outputs\apk\tenant\release\app-tenant-release.apk`.
Het klantenscherm gebruikt dezelfde WebView- en navigatiecode, met eigen
Android-resources voor het startadres, de naam, teksten en het icoon.

```powershell
.\gradlew.bat assembleCustomerDisplayRelease lintCustomerDisplayRelease --no-daemon
```

De klantenscherm-APK staat in
`app\build\outputs\apk\customerDisplay\release\app-customerDisplay-release.apk`.
Publiceer deze als `SuriRent-Klantenscherm-Kiosk-1.0.0.apk`.
Na uitrollen van de webapp kun je deze uploaden in
**Superadmin → Instellingen → Klantenscherm voor Android (APK)** met versie
`1.0.0`. De download verschijnt naast de klantenscherm-EXE in het eigen
**Klantenscherm**-blok op `/app/download`, niet in de footer.
`assembleRelease` bouwt beide varianten. Beide worden met dezelfde SuriRent-sleutel
ondertekend; hun verschillende package-ID's houden installaties en updates apart.

Releasebuilds hebben debugging uitgeschakeld. Er worden geen Firebase-, beheer-,
Bluetooth-print- of pushmodules van de beheerdersapp meegeleverd.

De lokaal gemaakte signeersleutel staat buiten de repository onder
`%LOCALAPPDATA%\SuriRent\AndroidSigning\tenant.jks`. Het bijbehorende wachtwoord
is met Windows DPAPI voor de huidige gebruiker versleuteld in
`tenant-password.dpapi`. Geef deze bestanden niet mee met de APK of in de Library.
Maak een beveiligde back-up van de sleutel en het wachtwoord voordat je van
Windows-account of computer wisselt; DPAPI kan niet op een ander account worden
ontsleuteld.

Voor een volgende build op dezelfde computer:

```powershell
Add-Type -AssemblyName System.Security
$signing = Join-Path $env:LOCALAPPDATA 'SuriRent\AndroidSigning'
$env:SURIRENT_ANDROID_KEYSTORE = Join-Path $signing 'tenant.jks'
$protected = [System.IO.File]::ReadAllBytes((Join-Path $signing 'tenant-password.dpapi'))
$password = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
$env:SURIRENT_ANDROID_KEY_PASSWORD = [System.Text.Encoding]::UTF8.GetString($password)
.\gradlew.bat assembleTenantRelease lintTenantRelease --no-daemon
Remove-Item Env:\SURIRENT_ANDROID_KEY_PASSWORD
```

De navigatietests hebben geen Android-apparaat of aanvullende dependencies nodig:

```powershell
javac -d build\policy-tests app\src\main\java\sr\surirent\tenant\NavigationPolicy.java tests\NavigationPolicyTest.java
java -cp build\policy-tests sr.surirent.tenant.NavigationPolicyTest
```
