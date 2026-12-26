# SuriRent POS Bridge (Android)

Zelfde connector als de Windows-exe, op een gewone telefoon. Telefoon en pinterminal moeten op hetzelfde wifi-netwerk zitten (http alleen naar lokaal IP).

Bouwen: JDK 17 + Android SDK 35, dan `gradlew assembleDebug` (of `assembleRelease` met SURIRENT_ANDROID_KEYSTORE / _KEY_PASSWORD / _KEY_ALIAS).
APK: `app\build\outputs\apk\`. De UI komt uit `desktop\pos-bridge.html`.

Installeren: APK op de telefoon zetten, "onbekende bronnen" toestaan, openen, server + sleutel invullen.
Tip: zet batterijoptimalisatie voor de app uit, anders kan de telefoon het pollen stoppen.
