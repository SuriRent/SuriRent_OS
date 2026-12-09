# SuriRent voor Windows

Deze Windows-app opent de online productieomgeving van SuriRent in Electron.
Internet en een SuriRent-account zijn nodig; de backend en database worden niet
meegeïnstalleerd. Het afzonderlijke Edge-profiel uit versie 1.1.0 wordt niet
overgenomen. De webomgeving wordt online bijgewerkt. Bouw en verspreid een
nieuwe installer voor wijzigingen aan de Windows-app zelf.

Electron ontvangt meldingen via Firebase, niet via Chromium Web Push. De
Windows-app vereist de bijbehorende Windows-meldingsroutes in de backend en
de aangepaste meldingspagina in de webomgeving. Activeer meldingen opnieuw
na uitloggen of een gebruikerswisseling. Registratiegegevens worden met
Windows-versleuteling in het gebruikersprofiel bewaard. Meldingen worden
alleen getoond nadat de server de ingelogde gebruiker en apparaatregistratie
opnieuw heeft bevestigd. Bij geen verbinding kunnen ze worden gemist.

De app opent beeldvullend met de normale Windows-titelbalk. Terwijl dit venster
actief is, staat de taakbalk erachter; Windows beheert de taakbalk weer normaal
bij het wisselen van app of het verkleinen van het venster. Het Windows-kruis
en **Alt+F4** verbergen de app in het systeemvak. Via het systeemvakpictogram
kun je SuriRent weer openen of volledig afsluiten.
Na volledig afsluiten ontvangt de app geen meldingen tot hij opnieuw wordt
gestart. Windows moet meldingen voor de app toestaan en de verbinding met
Firebase (`mtalk.google.com`, poort 5228) mag niet worden geblokkeerd.

## Bouwen

Installeer Node.js 22.12 of nieuwer en gebruik Windows met de .NET Framework
4.x-compiler. Plaats de Firebase-webconfiguratie in de genegeerde lokale
`firebase.config.env` met `FIREBASE_API_KEY`, `FIREBASE_PROJECT_ID`,
`FIREBASE_APP_ID`, `FIREBASE_SENDER_ID` en `FIREBASE_VAPID_KEY`. Dit zijn
clientconfiguratiewaarden; voeg nooit een serviceaccountsleutel toe. De
configuratie wordt in de installer opgenomen. Voer in deze map uit:

```powershell
npm ci
npm test
npm run build:windows
```

De 64-bits installer staat daarna in `dist`. De installer is niet digitaal
ondertekend; Windows SmartScreen kan daarom een waarschuwing tonen. Test
betalingen, externe aanmeldingen, camera, printen en randapparatuur in een
geschikte testomgeving voordat je de app verspreidt.

De Nederlandstalige installatiewizard gebruikt het SuriRent-logo en de
huisstijlbestanden in `assets`. De installatie-instellingen en het verwijderen
van de app blijven door de standaard NSIS-wizard afgehandeld.
