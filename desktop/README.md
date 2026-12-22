# SuriRent voor Windows

Deze Windows-app opent de online productieomgeving van SuriRent in Electron.
Internet en een SuriRent-account zijn nodig; de backend en database worden niet
meegeïnstalleerd. Het afzonderlijke Edge-profiel uit versie 1.1.0 wordt niet
overgenomen. De webomgeving wordt online bijgewerkt. Bouw en verspreid een
nieuwe installer voor wijzigingen aan de Windows-app zelf.
Publiceer de installer via **Superadmin → Instellingen → Windows-app (EXE)**.
Vul het versienummer in en upload de `SuriRent-Setup-…-x64.exe`. Na verwerking
verschijnt de nieuwste actieve versie op de marketingdownloadpagina, niet in de
footer. De bestanden staan in MongoDB GridFS, los van de Android-releases.
Verwijderen van een versie haalt die uit de publieke downloadlijst.

Electron ontvangt meldingen via Firebase, niet via Chromium Web Push. De
Windows-app vereist de bijbehorende Windows-meldingsroutes in de backend en
de aangepaste meldingspagina in de webomgeving. Na opnieuw inloggen met
hetzelfde account worden eerder geactiveerde meldingen automatisch hervat,
zowel met wachtwoord als met persoonlijke PIN. Tijdens het uitloggen en bij
een ander account worden geen meldingen van het vorige account getoond.
Een ander account moet meldingen zelf activeren. Registratiegegevens worden met
Windows-versleuteling in het gebruikersprofiel bewaard. Meldingen worden
alleen getoond nadat de server de ingelogde gebruiker en apparaatregistratie
opnieuw heeft bevestigd. Bij geen verbinding kunnen ze worden gemist.
De Windows-app bewaart de beheeraanmelding maximaal een jaar op dit apparaat;
uitloggen verwijdert de sessie, maar behoudt de versleutelde meldingsregistratie.
Bij een tijdelijke netwerkfout of HTTP 502, 503 of 504 op een vertrouwde
pagina probeert de app deze automatisch opnieuw te openen. Andere verzoeken,
zoals betalingen en formulierverzendingen, worden niet automatisch herhaald.

Voor een Bluetooth-bonprinter kiest de beheerder in de kiosk de printer in het
Bluetooth-venster van de Windows-app. Laat de printer aanstaan tijdens het
zoeken en bevestig zo nodig de koppeling of voer de pincode van de printer in.
De printer moet Bluetooth Low Energy en een ondersteunde schrijfservice bieden.
Voor deze functie is een nieuwe Windows-installer nodig.

Voor een wifi- of netwerkbonprinter installeer je de printer eerst met een
werkend stuurprogramma in Windows. Start de bijgewerkte SuriRent Windows-app
en laat deze actief, eventueel in het systeemvak. Schakel in kioskbeheer de
wifi-printer voor deze browser of app in, verbind de printerhulp, bevestig het
Windows-koppelvenster en kies de printer. Herhaal de koppeling per browser of
PWA en sta toegang tot dit apparaat of het lokale netwerk toe als de browser
hierom vraagt. Deze lokale keuze verandert de printerinstelling van andere kiosks niet.
De website en Windows-app moeten beide zijn bijgewerkt. Een testbon toont of
de printer werkt; niet ieder printermodel of stuurprogramma wordt ondersteund.
Een melding dat Windows de bon heeft ontvangen bevestigt niet dat die fysiek
is afgedrukt.

Voor opdrachten vanaf andere apparaten kiest een beheerder op de
printercomputer **Beschikbaar maken voor andere apparaten**. Laat de gekoppelde
browser of Windows-app open en online; een PWA kan op de achtergrond worden
gepauzeerd. Kies op het andere apparaat de wifi-printer bij de bon. Opdrachten
op afstand worden niet automatisch verstuurd. Verwijder de koppeling voordat je
een andere Windows-printer kiest. Bij een ontbrekende bevestiging controleer
je eerst de printer voordat je opnieuw afdrukt: de bon kan al onderweg zijn.

Contracten kun je in beheer en in de kiosk via **Print** naar een wifi-printer
sturen. Kies een Windows-printer die A4 ondersteunt; alle pagina's worden als
één document aangeboden. Contracten mogen maximaal 30 pagina's en 5 MB groot
zijn; ook voor de gerenderde afdruk geldt een groottelimiet. Hiervoor moeten de website, backend en Windows-app
zijn bijgewerkt; installeer de nieuwe Windows-app op de printercomputer.
Voor afdrukken vanaf een ander apparaat moet de printercomputer gekoppeld en
online blijven zoals hierboven beschreven. Controleer bij twijfel eerst de
fysieke afdruk voordat je opnieuw print.

De app opent beeldvullend met de normale Windows-titelbalk. Bij het openen
wordt de onzichtbare Windows-vensterrand buiten het scherm
geplaatst, zodat langs de zijkanten en onderaan geen bureaublad zichtbaar blijft.
Dit gebruikt de werkelijke schermpixels, ook bij Windows-beeldschaling.
Terwijl het venster actief is, staat de taakbalk erachter; Windows beheert de taakbalk weer normaal
bij het wisselen van app of het verkleinen van het venster. Het Windows-kruis
en **Alt+F4** verbergen de app in het systeemvak. Via het systeemvakpictogram
kun je SuriRent weer openen of volledig afsluiten.
Als een oudere taakbalksnelkoppeling een tweede pictogram opent, maak die los
en zet de bijgewerkte app opnieuw vast.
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

Voor een afzonderlijke POS-previewconnector gebruik `npm run build:pos-preview`.
Deze verbindt uitsluitend met `https://preview.surirent.sr` en gebruikt
`%APPDATA%\SuriRent-POS-preview`, een eigen Windows-appidentiteit en installer.
De productieconnector en zijn registratie worden niet overgenomen of aangepast.
De betaalverwerking is in voorbereiding, maar terminalkoppeling en
betaalopdrachten zijn in deze previewbuild geblokkeerd. Controleer eerst de
volledige betaalroute en mogelijke invloed op de bestaande terminalkoppeling.

De 64-bits installer staat daarna in `dist`. De installer is niet digitaal
ondertekend; Windows SmartScreen kan daarom een waarschuwing tonen. Test
betalingen, externe aanmeldingen, camera, printen en randapparatuur in een
geschikte testomgeving voordat je de app verspreidt.

De Nederlandstalige installatiewizard gebruikt het SuriRent-logo en de
huisstijlbestanden in `assets`. De installatie-instellingen en het verwijderen
van de app blijven door de standaard NSIS-wizard afgehandeld.
Om het transparante Windows-pictogram en de wizardafbeeldingen opnieuw te
genereren, voer `python assets\create-installer-art.py` uit met Pillow.

## Aparte huurders-EXE

`npm run build:huurder` bouwt **SuriRent Huurder** als afzonderlijke Windows-app,
met een huurder-icoon in dezelfde oranje stijl. De installer staat in
`dist-huurder`. Deze app opent `https://app.surirent.sr/kiosk/huurder`, heeft
een eigen installatie en gebruikersprofiel, en vervangt de beheerders-EXE niet.
Lokaal starten kan met `npm run start:huurder` nadat de icoonbestanden zijn gebouwd.

De huurders-app start in Electron-kioskmodus, zonder titelbalk of taakbalk.
**Vier keer Esc binnen drie seconden** verlaat het volledige scherm; daarna
**nogmaals vier keer Esc binnen drie seconden** sluit de app volledig.
Een andere toets onderbreekt de reeks; Esc vasthouden telt maar eenmaal.
Betaalvensters kunnen afzonderlijk worden gesloten zonder de kiosk te verlaten.

Dit is **app-vergrendeling**, geen volledige Windows-vergrendeling. De
Esc-uitgang heeft geen PIN en is dus toegankelijk voor iedereen die de
toetsenreeks kent. Windows-systeemtoetsen en andere programma's worden niet
door deze EXE geblokkeerd. De installer configureert geen Windows-kioskaccount
en wijzigt geen Windows-beveiligingsbeleid. Volledige systeemvergrendeling
vereist afzonderlijke Windows-inrichting en een passende Windows-editie.

## Aparte klantenscherm-EXE

`npm run build:klantenscherm` bouwt **SuriRent Klantenscherm** voor Windows x64
naar `dist-klantenscherm`, met een eigen oranje monitor-/klanticoon. De app
opent `https://app.surirent.sr/klantenscherm` en heeft een eigen installatie
en gebruikersprofiel; de beheer- en huurdersapps worden niet vervangen.
Lokaal starten kan met `npm run start:klantenscherm` nadat
`python assets\create-installer-art.py --customer-display` is uitgevoerd.

Klantenscherm en huurdersapp gebruiken dezelfde kioskvergrendeling:
beeldvullend zonder menu of taakbalk, vier keer Esc binnen drie seconden
om volledig scherm te verlaten en daarna vier nieuwe Esc om af te sluiten.
De hierboven beschreven beperkingen van app-vergrendeling gelden ook hier.

Publiceren kan via **Superadmin → Instellingen → Klantenscherm voor Windows (EXE)**.
Upload de installer met versie `1.0.0`; na verwerking verschijnt hij in het
aparte **Klantenscherm**-blok op de marketingdownloadpagina `/app/download`.
De beheer- en huurdersdownloads blijven apart en de footer bevat geen downloads.

Na activering en koppeling kan een beheerder bij een actieve connector een
verbindingstest starten in Betaalmethoden. De Windows-app ontvangt deze bij de
volgende cloudcontrole en bevestigt de test afzonderlijk via HTTPS. De test
verloopt na twee minuten en bevat geen betaalgegevens; een bevestiging zegt
niets over de pinautomaat en start of boekt geen betaling. Bij een onbekende
uitkomst kan de beheerder de teststatus afzonderlijk controleren.
In de kioskweergave van Betaalmethoden kan een beheerder een actieve
Windows-connector als voorkeur kiezen en **Test vanaf deze kiosk** starten.
De voorkeur staat alleen in de browseropslag, per bedrijf; andere browsers
en apparaten delen haar niet. Een ingetrokken of niet meer gevonden connector
wordt als onbeschikbaar getoond. De test gebruikt de bedrijfsgebonden
kiosksessie en vereist HTTPS en de ingeschakelde productieconnector. De voorkeur
identificeert geen kioskapparaat, is geen betaalautorisatie en wordt nog niet
voor betaalopdrachten gebruikt. Een gevonden test zonder bekende eigen test-ID
kan niet aan de eerdere poging worden toegeschreven.

Bij een opgeslagen connectorvoorkeur toont de kiosk naast het printericoon
groen als het kiosk-livekanaal verbonden is en de gekozen connector recent
contact met de cloud had. Rood betekent dat een van beide bekend offline is;
oranje betekent dat de connectorstatus onbekend is. Dit is geen controle van
de pinautomaat of bewijs van betaling.

De POS Connector toont zijn recente cloudstatus en blijft na sluiten van het
venster in het systeemvak actief. Via het systeemvakmenu kan de app volledig
worden afgesloten. Automatisch starten na Windows-aanmelding is niet ingesteld.

In Betaalmethoden kan een beheerder per productieconnector handmatig
POS-opdrachten bekijken, ook na intrekking of uitschakeling van de connector.
Elke pagina bevat maximaal 50 opdrachten en is een momentopname; gegevens
kunnen tijdens het bladeren veranderen. Dit overzicht geeft geen opdrachten
uit en bewijst niet dat een betaling is uitgevoerd of veilig opnieuw kan worden
gestart.

De Windows-module `pos-connector-registration.js` kan ook een afzonderlijke
productieregistratie voorbereiden. Die vereist HTTPS, accepteert alleen een
productiebevestiging en bewaart de registratie versleuteld met een
productiemarkering, zodat proef- en productiegegevens niet uitwisselbaar zijn.
De module is nog niet opgenomen in de gewone Windows-app of installer. Voor lokaal
ontkoppelen moet een beheerder eerst de productieconnector intrekken en een
eenmalige code aanvragen. Het lokale bestand blijft staan bij een onbevestigd
antwoord of gewijzigde registratie. Transactiejournalen worden hierbij niet
verwijderd en onzekerheden over betalingen moeten afzonderlijk worden opgelost.
De voorbereidende verbindingscontrole kan met een actieve productieregistratie
de server bereiken. `online` betekent alleen dat die connector recent contact
had met SuriRent; het zegt niets over de bereikbaarheid van de pinautomaat.
De controle start niet automatisch en staat uit als de productieschakelaar uitstaat.
De interface onderscheidt een aanwezige, leesbare registratie van een
niet-afgeronde of onleesbare registratie. Bij onduidelijkheid mag niet opnieuw
worden gekoppeld zonder de oude registratie eerst in SuriRent in te trekken.

Voor de afzonderlijke registratie-interface bestaat `npm run start:pos-instellen`.
Deze interface heeft ook een eigen installer, start geen betaalopdracht en controleert
de SuriRent-verbinding alleen op verzoek. Ze gebruikt een eigen Windows-profiel;
de productieregistratie op de server blijft standaard uitgeschakeld.
