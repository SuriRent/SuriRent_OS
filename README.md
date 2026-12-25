# SuriRent

**Slim huurbeheer. Meer controle.**

SuriRent is een webapplicatie voor vastgoed- en huurbeheer. De repository bevat een React-frontend, een FastAPI-backend en een MongoDB-database. De applicatie biedt onder meer beheer voor bedrijven, appartementen, huurders, betalingen en facturen, plus een kiosk- en huurdersportaal. De frontend en API worden op hetzelfde domein aangeboden.

## Inhoud

- [Architectuur](#architectuur)
- [Deployen met Coolify](#deployen-met-coolify)
- [Omgevingsvariabelen](#omgevingsvariabelen)
- [Lokale ontwikkeling](#lokale-ontwikkeling)
- [Beheer en onderhoud](#beheer-en-onderhoud)
- [Mappenstructuur](#mappenstructuur)

De zwevende WhatsApp-knop op de marketingwebsite gebruikt het nummer onder
**Superadmin > Instellingen > Bankoverschrijving > WhatsApp**. Vul een nummer
met landcode in en sla de instellingen op. Een leeg nummer verbergt de knop.
Deze contactknop opent WhatsApp rechtstreeks en gebruikt geen berichtenprovider.

## Architectuur

De Coolify-deployment gebruikt de services uit `docker-compose.yml`:

| Service | Functie |
| --- | --- |
| `web` | React Single-Page Application, gebouwd met Node.js en geserveerd door Nginx op containerpoort `80`. Zowel het marketingdomein als het app-domein wijzen naar deze service. Nginx routeert `/api/`-verkeer en WebSockets door naar de backend en ondersteunt frontend-routes. |
| `app` | FastAPI-backend op poort `8000`, gestart met één Uvicorn-worker. |
| `database` | MongoDB 7 als single-node replica set `rs0`. Data staat in de persistente Docker-volume `mongo_data`; één node biedt geen redundantie. |
| `mongo-keyfile-init` | Maakt bij eerste initialisatie een MongoDB-keyfile in een beschermde persistente volume. |
| `mongo-keyfile-init` | Blokkeert automatisch starten als de bestaande datavolume geen eerder door deze setup geplaatst initialisatiemarkering bevat. |
| `mongo-replica-init` | Initialiseert de nieuwe, lege database als replica set. |

Alleen `web` hoeft publiek bereikbaar te zijn. Coolify verzorgt HTTPS en routeert beide domeinen naar containerpoort `80`; de API (`app`) en database blijven intern op het Compose-netwerk. De React-app toont de marketingwebsite op `REACT_APP_MARKETING_HOST` en de inlog-/beheerapp op `REACT_APP_APP_URL`. Nginx geeft `/api/` intern door aan `app`. De backend-healthcheck gebruikt `/api/health`; Nginx geeft die route publiek door als `/api/health`.

De frontend-build maakt voor openbare marketingroutes pagina-specifieke SEO-metadata, tekst voor bezoekers zonder JavaScript en een sitemap. De praktische gidsen gebruiken dezelfde teksten met en zonder JavaScript. Nginx gebruikt deze pagina's alleen op `REACT_APP_MARKETING_HOST` (standaard `surirent.sr`); app- en bedrijfsroutes houden hun normale SPA-shell. De metadata, samenvattingen en gidsen zijn buildstandaarden uit `frontend/src/lib/marketing-seo.json`: wijzigingen in de live landing-editor worden met JavaScript zichtbaar, maar veranderen deze statische buildstandaarden niet. Werk bij blijvende tekstwijzigingen ook de standaarden bij en maak een nieuwe build.

## Deployen met Coolify

1. Maak in Coolify een **Docker Compose**-resource aan voor deze repository en gebruik `docker-compose.yml`.
2. Stel de vereiste variabelen uit `.env.example` in via de environment-instellingen van de resource. Gebruik unieke, sterke wachtwoorden en geheimen. Genereer bijvoorbeeld secrets met `openssl rand -hex 32`.
3. Configureer **beide** publieke HTTPS-domeinen op de `web`-service, met containerpoort `80`: het marketingdomein en het app-domein. Verwijder het publieke domein van de `app`-service; die service is alleen de interne API.
4. Stel `APP_PUBLIC_URL` en `APP_PUBLIC_HOST` in op het app-domein. Zet in `CORS_ORIGINS` beide origins, gescheiden door een komma. Stel `REACT_APP_MARKETING_HOST` in op de marketing-hostname zonder schema en `REACT_APP_APP_URL` op de volledige app-URL.
5. Laat `REACT_APP_BACKEND_URL` leeg voor API-verkeer via dezelfde origin. De Nginx-proxy op `web` stuurt `/api/` door naar de interne API. De waarden met `REACT_APP_` worden tijdens de Docker-imagebuild ingebakken; voer na wijziging een nieuwe build/deploy uit.
6. Deploy de resource.

Gebruik voor `MONGO_ROOT_PASSWORD` een hexadecimaal wachtwoord, zodat het veilig in de MongoDB-connection-URI kan worden gebruikt. Het interne MongoDB-keyfile wordt eenmalig gemaakt in de persistente volume `mongo_keyfile`; bewaar daarvan een beveiligde back-up en vervang de sleutel niet zomaar. Houd MongoDB-inloggegevens en encryptiesecrets stabiel voor een bestaande database: veranderen van de MongoDB-wachtwoorden zonder de database mee te werken maakt de verbinding stuk; veranderen van de encryptiesleutel kan opgeslagen integratiegegevens onleesbaar maken.

De keyfile-initializer controleert de MongoDB-datavolume voordat MongoDB start. Als die al data bevat en de keyfile-volume geen initialisatiemarkering heeft, stopt Compose bewust; zo wordt een bestaande standalone database niet automatisch omgezet. Voer eerst een afzonderlijk geteste migratie uit; deploy deze configuratie niet rechtstreeks op bestaande productiegegevens.

De backend draait bewust met één worker: achtergrondtaken en PIN-throttling gebruiken proceslokale status. Meerdere workers zouden die status per worker opsplitsen.

### Initiële accounts en bestaande databases

- Bij de eerste start maakt de backend een adminaccount aan met `ADMIN_EMAIL` en `ADMIN_PASSWORD`. Bij volgende starts wordt het wachtwoord van dat account opnieuw gelijkgezet aan `ADMIN_PASSWORD`; houd deze variabele daarom bij als bron van waarheid.
- De superadmin wordt alleen aangemaakt als `SUPERADMIN_EMAIL` nog niet bestaat. Een bestaand account wordt niet automatisch bijgewerkt als de variabelen wijzigen. Wijzig bij gebruik van een bestaande database het eerder standaard aangemaakte superadmin-wachtwoord voordat de deployment publiek bereikbaar wordt.
- `SUPERADMIN_PIN` is optioneel en wordt alleen gebruikt om een ontbrekende superadmin-pincode eenmalig in te stellen. De PIN wordt gehasht opgeslagen; een bestaande PIN wordt nooit overschreven. Verwijder de variabele uit Coolify nadat de eerste start met succes is afgerond. Als de database al een PIN-hash bevat, wordt deze variabele genegeerd.
- De standaard databasenaam is `vastgoed_kiosk`; die naam staat ook in `.env.example`.
- De Compose-configuratie schakelt het opnieuw instellen van de demo-PIN en de periodieke demo-reset uit.
- Als de demo-reset is ingeschakeld, wordt de demo elke 24 uur om 00:00 UTC teruggezet naar de standaard testgegevens. De timer toont uren, minuten en seconden.
- Het gedeelde demo-account (`is_demo` of het ingestelde `DEMO_EMAIL`) krijgt geen persoonlijke-PIN-setup bij inloggen of in de PWA. Het opslaan van een persoonlijke PIN is voor dit account uitgeschakeld; gewone accounts behouden hun PIN-setup.

### Maandelijkse pakketwijzigingen

Bij een upgrade wordt alleen het prijsverschil voor de resterende kalenderdagen
(inclusief de aanvraagdag) gefactureerd. Het hogere pakket wordt actief na volledige
betaling van de wijzigingsfactuur; de oorspronkelijke abonnementsfactuur blijft staan.
Een downgrade wordt ingepland op de eerste dag van de volgende maand en maakt geen
extra factuur aan. Dit geldt ook voor een downgrade naar een gratis maandpakket.
Tijdens een bestaande proefperiode verandert een maandpakket direct, zonder wijzigingsfactuur. Voor nieuwe proefperiodes met klantkeuze is pakketwijziging door de klant pas na betaling beschikbaar.
De dagelijkse factuurtaak en het abonnementsoverzicht verwerken ingegane downgrades.
Andere factuurintervallen behouden hun bestaande betaalgestuurde wijzigingsproces.

Reguliere maandfacturen worden op de 28e opgesteld voor die kalendermaand, met de
10e van de volgende maand als betaaldeadline. Een handmatige maandfactuur kiest
standaard de laatst verstreken 28e-cyclus: op 4 december dus november, op
28 december december. De deadline volgt altijd de factuurperiode, ook bij late
aanmaak en maandelijkse pakketwijzigingen; e-mails en PDFs vermelden diezelfde datum.
Eerste registratie- en pakketwijzigingsfacturen kunnen direct worden aangemaakt
volgens het bestaande activeringsproces. Kwartaal- en jaarfacturatie zijn ongewijzigd.

Superadmins kunnen een afzonderlijke onbetaalde handmatige maandfactuur corrigeren
via `PATCH /superadmin/subscription-invoices/{id}`, met `expected_amount`, het
gecorrigeerde totaal `amount`, `period_start` en `reason`. Betalingsregistraties en
dubbele maandfacturen blokkeren de correctie. Het factuur-ID en bestaande
betaalpogingen blijven behouden; de wijziging wordt op de factuur en in de auditlog
vastgelegd. Een eventueel nog lopende betaling telt alleen voor het oorspronkelijke
providerbedrag mee, niet automatisch voor het nieuwe factuurtotaal.

Het kioskoverzicht toont de volgende nieuwe factuurdatum: kalendermaanden met een
bestaande maandfactuur worden in de weergave overgeslagen, ook als die factuur nog
openstaat. De ingangsdatum van een pakketwijziging en de betaaldeadline van bestaande
facturen blijven afzonderlijk zichtbaar; de facturatieplanning zelf wordt niet gewijzigd.

Betalen vanuit de kiosk gebruikt op mobiel een schermvullend venster en vanaf
768 pixels een gecentreerde popup met achtergrondoverlay. Beide hebben ruime
keuzekaarten voor de betaalmethoden en een vaste betaalactie onderaan.
De vier informatieblokken blijven op de gewone registratiepagina staan,
maar worden in deze popup niet getoond. De oorspronkelijke kiosk-URL wordt per
factuur in sessieopslag bewaard, zodat ook een betaling na opnieuw kiezen van een
betaalmethode teruggaat naar de kiosk in plaats van naar het abonnementenbeheer.
Uni5Pay gebruikt vanuit deze popup rechtstreeks de oorspronkelijke kiosk-route
als callback, met de factuur en transactie in de URL. Hierdoor werkt terugkeren
ook zonder de oorspronkelijke browser-sessieopslag, bijvoorbeeld na een betaling
vanuit de lokale frontend. De betaalstatus wordt alsnog bij de backend gecontroleerd.

### Omgevingsvariabelen

Vul placeholders met eigen waarden in voordat je deployt. Zet geen productiegeheimen in Git.

| Variabele | Vereist | Doel |
| --- | --- | --- |
| `MONGO_ROOT_USERNAME` | Ja | MongoDB root-gebruikersnaam, gebruikt door de backend-connection-URI. |
| `MONGO_ROOT_PASSWORD` | Ja | MongoDB root-wachtwoord; gebruik hexadecimale tekens. |
| `DB_NAME` | Nee | Databasenaam; standaard `vastgoed_kiosk`. |
| `JWT_SECRET` | Ja | Geheim voor ondertekening van authenticatietokens. |
| `PDF_AES_PASSWORD` | Ja | Geheim voor PDF-beveiliging. |
| `SETTINGS_ENCRYPTION_KEY` | Nee | Sleutel voor encryptie van opgeslagen integratie-instellingen. Leeg gebruikt de backend de JWT-secret als basis. |
| `ADMIN_EMAIL` | Ja | E-mailadres voor het initiële adminaccount. |
| `ADMIN_PASSWORD` | Ja | Wachtwoord van het adminaccount; dit wordt bij elke backendstart toegepast. |
| `SUPERADMIN_EMAIL` | Ja | E-mailadres voor het initiële superadminaccount. |
| `SUPERADMIN_PASSWORD` | Ja | Wachtwoord dat wordt gebruikt wanneer het superadminaccount voor het eerst wordt aangemaakt. |
| `SUPERADMIN_PIN` | Nee | Eenmalige initiële superadmin-PIN van precies vier cijfers; alleen ingesteld als het account nog geen PIN-hash heeft. |
| `APP_PUBLIC_URL` | Ja | Publieke URL van de app, inclusief `https://`. |
| `APP_PUBLIC_HOST` | Nee | Publieke hostname zonder schema, gebruikt voor host-/domeinfuncties. |
| `CORS_ORIGINS` | Ja | Toegestane frontend-origin(s), zoals `https://rent.example.com`. |
| `REACT_APP_BACKEND_URL` | Nee | Frontend API-origin tijdens de build; leeg gebruikt same-origin `/api`-verkeer. |
| `REACT_APP_MARKETING_HOST` | Ja bij gescheiden domeinen | Marketing-hostname zonder `https://` of afsluitende slash; bepaalt waar de marketingwebsite wordt getoond. |
| `REACT_APP_APP_URL` | Ja bij gescheiden domeinen | Volledige publieke app-URL; marketinglinks naar aanmelden/inloggen verwijzen hiernaartoe. |
| `EMERGENT_LLM_KEY` | Nee | Optionele AI-, spraak- en gerelateerde Emergent-integraties. |
| `GEMINI_API_KEY` | Voor Scan ID zonder Azure | Centrale Google Gemini-key om ID-kaarten uit te lezen. |
| `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT` | Voor Scan ID met Azure | HTTPS-endpoint van de Azure Document Intelligence-resource. |
| `AZURE_DOCUMENT_INTELLIGENCE_KEY` | Voor Scan ID met Azure | API-sleutel van dezelfde Azure-resource. |
| `AZURE_DOCUMENT_INTELLIGENCE_COMPANY_IDS` | Voor Scan ID met Azure | Bedrijfs-ID's die Azure mogen gebruiken, gescheiden door komma's. |
| `INTEGRATION_PROXY_URL` | Nee | Optionele basis-URL voor de object-storage-integratie. |
| `STRIPE_PUBLISHABLE_KEY` | Nee | Optionele Stripe publishable key. |
| `STRIPE_SECRET_KEY` | Nee | Optionele Stripe secret key. |
| `STRIPE_WEBHOOK_SECRET` | Nee | Optioneel Stripe-webhookgeheim. |
| `VAPID_PUBLIC_KEY` | Nee | Optionele publieke sleutel voor webpush. |
| `VAPID_PRIVATE_KEY_B64` | Nee | Optionele base64-gecodeerde VAPID-private key. |
| `VAPID_CONTACT` | Nee | Optioneel contactadres voor webpush, bijvoorbeeld `mailto:admin@example.com`. |
| `PLATFORM_SMTP_HOST` | Nee | SMTP-server voor platformmails. |
| `PLATFORM_SMTP_PORT` | Nee | SMTP-poort; standaard `587`. |
| `PLATFORM_SMTP_USERNAME` | Nee | SMTP-gebruikersnaam. |
| `PLATFORM_SMTP_PASSWORD` | Nee | SMTP-wachtwoord. |
| `PLATFORM_SMTP_TLS` | Nee | Gebruik TLS voor platform-SMTP; standaard `true`. |
| `PLATFORM_FROM_NAME` | Nee | Afzendernaam voor platformmails; standaard `SuriRent`. |
| `PLATFORM_FROM_EMAIL` | Nee | Afzenderadres voor platformmails. |

Optionele integraties zijn niet bruikbaar totdat ze correct zijn geconfigureerd. Instellingen voor klantgebonden e-mail- en andere integraties kunnen daarnaast in de applicatie worden ingesteld.

Wachtwoordherstel en meldingen over websitecontact en Enterprise-aanvragen gebruiken de SMTP-instellingen onder **SaaS-instellingen**, met `PLATFORM_SMTP_*` als terugval wanneer SaaS-SMTP niet is ingesteld. Een mislukte herinnering voor een achterstallige abonnementsfactuur wordt bij de volgende dagelijkse controle opnieuw geprobeerd.

Automatische platformmails over registratie, proefperioden, achterstallige abonnementsfacturen, ontvangen betalingen, opzegging en heractivering, websitecontact en Enterprise-aanvragen krijgen ook een korte sms via de berichteninstellingen onder **SaaS-instellingen**. Configureer daar het sms-nummer van iedere superadmin en bij ieder bedrijf het sms-nummer voor de eigenaar; zelfregistratie gebruikt het opgegeven telefoonnummer. Nummers moeten een landcode bevatten. De verzendgeschiedenis toont ontbrekende of ongeldige nummers, uitgeschakelde sms en afleverstatussen. Overgeslagen, mislukte en onbevestigde sms-pogingen worden niet automatisch opnieuw verstuurd; bij e-mailherstel blijft de herstelcode uitsluitend via het gekozen kanaal gaan. Pdf-bijlagen worden niet via sms verstuurd.

Uni5Pay+ voor SaaS-abonnementen wordt ingesteld onder **Admin → SaaS-instellingen**; test- en live-API-keys worden versleuteld opgeslagen. De checkout ondersteunt een Uni5Pay-hosted betaallink en directe QR-betaling, alleen in SRD. Facturen worden pas betaald gemarkeerd nadat de backend status, bedrag en valuta server-side bij Uni5Pay heeft geverifieerd. Hiervoor moeten `APP_PUBLIC_URL` en de publieke `/api`-route bereikbaar zijn voor Uni5Pay. Dit schakelt geen Uni5Pay-betaalflow voor huurders of kioskbetalingen in.

Nieuwe abonnementsfacturen bevatten een betaallink die zonder inloggen toegang geeft tot alleen die factuur. Ook de factuurmail en de automatische betalingsherinnering bevatten deze betaalknop in de e-mail zelf, zolang de factuur openstaat. De link is 180 dagen geldig; wie de PDF of e-mail ontvangt kan de factuur bekijken en betalen. Voor een verlopen link kan een nieuwe PDF worden verstuurd. De backend controleert de status en het saldo opnieuw bij het starten van de betaling. Een eerder bij een provider geopend betaalverzoek wordt hierdoor niet automatisch ingetrokken: controleer een onzekere betaling voordat u opnieuw betaalt. Voor bankoverschrijving via deze publieke checkout wordt het betaalbewijs via support aangeleverd. De frontend en backend moeten beide zijn bijgewerkt; voor terugkeer van de betaalprovider is hetzelfde browsertabblad nodig.

Platform-sms bij directe betaalregistratie, bevestiging van een abonnement na de proefperiode, een automatisch aangemaakte abonnementsfactuur en een factuurherinnering bevat een factuurgebonden betaallink zonder inloggen, zolang de factuur openstaat. Een proefherinnering voor betaling of een verlopen proefperiode na akkoord bevat deze link alleen als er al een openstaande factuur bestaat; hiervoor wordt niet voortijdig een factuur aangemaakt. De link is 180 dagen geldig. Platform-sms vereist een ingeschakeld berichtenaccount en een geldig telefoonnummer en kan maximaal twee sms-delen gebruiken. Bekijk de verzendstatus bij **Superadmin → WhatsApp & SMS**; acceptatie door de aanbieder betekent niet dat het bericht is afgeleverd.

Superadmins ontvangen via hetzelfde platformaccount een sms bij een nieuwe klantregistratie en bij een bevestigde abonnementsbetaling, ook bij een deelbetaling. Elke superadmin heeft hiervoor een geldig telefoonnummer bij het eigen account nodig. Een aanvraag die nog op goedkeuring wacht veroorzaakt geen betalingsmelding. Per gebeurtenis en ontvanger wordt maximaal één sms-poging gedaan.

Retourneert Uni5Pay bij een directe QR-betaling alleen `PAID`, zonder `extOrderNo`, `amount` en `currency`, dan blijft automatische verwerking geblokkeerd. De melding waarschuwt om niet opnieuw te betalen; laat Uni5Pay de ontbrekende verificatiegegevens bevestigen. Dit geldt ook voor directe QR-betalingen in kiosks.

Mopé voor registratiebetalingen wordt afzonderlijk ingesteld onder **Admin → SaaS-instellingen** met het live webshoptoken van het SuriRent-bedrijfsaccount. Hiervoor moet Hakrinbank de webshopfunctie activeren; het token wordt versleuteld opgeslagen. Testtokens worden geweigerd, zodat gesimuleerde betalingen geen echte abonnementen activeren. Configureer `APP_PUBLIC_URL` als publieke HTTPS-origin en geef de webhook-URL uit de instellingen aan Mopé door. Bij terugkeer of een webhook controleert de backend het betaalverzoek, bedrag en valuta bij Mopé voordat de factuur wordt verwerkt. Deze instelling staat los van Mopé voor huurders en kiosks.

In de kiosk staan alle beheeronderdelen onder **Snel toevoegen → Beheer**; de hamburgerknop links is verwijderd. Op mobiel opent de plus het menu, op desktop de knop **Snel toevoegen** in de onderbalk. Handleiding, NFC en Kasgeld staan bij de snelle acties; de rondleiding staat bij Beheer. De bestaande rol- en pakketrechten blijven gelden.

Kioskmedewerkers hebben toegang tot de kioskfuncties, maar niet tot bedrijfsinstellingen of het wijzigen van beheerdersinlog en -rechten. Via **Snel toevoegen → Beheer → Notificaties** kunnen zij browsermeldingen voor hun eigen medewerkeraccount en toestel aanzetten; op iPhone is daarvoor installatie op het beginscherm nodig. Kioskbetalingen worden direct geboekt. Deze toegang en meldingen vereisen de bijgewerkte frontend én backend.

De zoekbalk op het kioskstartscherm filtert de appartementen van de geselecteerde locatie op appartementnummer, huurder, locatienaam of adres.

De mobiele onderbalk is compact, met knoppen van minimaal 44 px hoog en behoud van de veilige ruimte voor de thuisknop. De mobiele kiosk volgt de actuele schermhoogte, ook als de Safari-werkbalk na terugkeer van een betaalprovider verandert, zodat er geen lege strook boven de onderbalk ontstaat. De desktopbalk blijft ongewijzigd.

Het financiële overzicht gebruikt op mobiel korte labels, zoals **Achterst. (2 mnd.)** en **Maandhuur · dec 2026**, met het bedrag ernaast. Op desktop blijven de volledige omschrijvingen staan.

Op het mobiele scherm **Wat wilt u betalen?** staat het numpad altijd open. Alleen de lijst met achterstallige huur, huidige maand en termijnen scrolt; het numpad en de betaalknop blijven op hun plek boven de onderste menubalk.

Vanuit het financiële overzicht kan een beheerder, boekhouder of kioskmedewerker met **Verhuizing starten** de bestaande vertrekprocedure openen voor de geselecteerde huurder. Vertrekdatum, openstaande facturen, borg en schade worden eerst getoond; afrekenen vereist een afzonderlijke definitieve bevestiging. Na afronden keert de kiosk terug naar de vernieuwde appartementenselectie.

Blijft na de verhuizing een restschuld over, dan opent **Restschuld innen** direct vanaf de borgafrekening de bestaande betaalprocedure, zonder omweg via het archief. Openen registreert nog geen betaling; **Betaling ontvangen** bevestigt de gekozen betaalmethode. Annuleren keert terug naar de borgafrekening en de restschuld blijft openstaan. Borgverrekening verlaagt de huurschuld maar verandert het kasgeldsaldo niet: het betreft al ontvangen borg, geen nieuwe kasbeweging. Alleen een daadwerkelijke borgterugbetaling wordt als kasuitgave geboekt.

Voor betalingen op een later moment staat **Restschulden** rechtstreeks op het kiosk-startscherm (bij zowel locaties als appartementen), zichtbaar voor beheerders, boekhouders en kioskmedewerkers. Dit overzicht toont alleen vertrokken huurders met een openstaande restschuld. Zoek op naam of vorig appartement en kies **Innen**; na het afronden van de betaling wordt de lijst vernieuwd.

Beheerders, boekhouders en kioskmedewerkers kunnen daar ook **Afboeken als oninbaar** kiezen. Een reden en een afzonderlijke definitieve bevestiging zijn verplicht. De backend controleert het getoonde bedrag en legt de volledige afboeking samen met bedrag, valuta, datum en verantwoordelijke atomair bij de huurder vast; gelijktijdig innen of nogmaals afboeken kan niet dezelfde restschuld verwerken. Er ontstaat geen betaling of kasuitgave en facturen worden niet als betaald gemarkeerd. De huurder verdwijnt uit de actieve restschuldenlijst; de afboeking blijft zichtbaar bij de facturen/historie in het huurdersarchief. Huurders met afboekingen kunnen niet permanent worden verwijderd. Afboeken is geen juridische kwijtschelding. Deze actie vereist de bijbehorende backendroute `POST /api/tenants/{tenant_id}/write-off-debt`.

**Restschuld innen** gebruikt dezelfde betaalmethodeconfiguratie en online betaalvensters als gewone kioskbetalingen: contant en bankoverschrijving zijn standaard; Stripe, Mopé en Uni5Pay+ verschijnen alleen wanneer ingeschakeld en toegestaan voor het bedrijf. Uni5Pay+ is alleen beschikbaar voor SRD. Een losse optie Pinnen wordt niet meer aangeboden. Online betalingen worden pas na providerverificatie geboekt, gekoppeld aan huurder, bedrag, valuta en betaalreferentie. Bij een mislukte boeking kan dezelfde bevestigde betaling opnieuw worden verwerkt zonder een nieuwe betaling te starten. Een ontbrekende nieuwe backend (`GET /api/kiosk/debt-payment-options`) blokkeert het starten van online restschuldbetalingen, zodat de frontend nooit eerst geld laat betalen dat een oude backend niet kan verwerken.

Met **SMS-betaallink** in **Restschuld innen** kan een beheerder of boekhouder na bevestiging een persoonlijke betaallink sturen naar het opgeslagen telefoonnummer. Hiervoor zijn bedrijfs-SMS en een online betaalmethode nodig. Verzenden registreert geen betaling; de link blijft zeven dagen geldig en gebruikt alleen de ingestelde online providers. De link hoort bij dit specifieke vertrek en wordt onbruikbaar na heractivering, verwijderen of een ander vertrek. Betaalde of afgeboekte restschuld kan niet nogmaals via de link worden betaald. Zodra een link een online betaling start, blokkeert een reservering gelijktijdige linkbetalingen, andere betaalmethoden, afboeking, heractivering en verwijderen. Contant innen kan na een expliciete waarschuwing; een latere online ontvangst wordt voor controle en handmatige terugbetaling gemarkeerd. Bij Stripe wordt annulering geprobeerd. Een onzekere betaalstatus blijft ter controle geblokkeerd; betaal niet opnieuw. Bij onzekere SMS-verzending moet eerst de SMS-geschiedenis worden gecontroleerd. De backendroute `POST /api/tenants/{tenant_id}/debt-checkout/sms` en de bijbehorende checkoutverwerking moeten zijn uitgerold.

Elke nieuwe demo en demo-reset bevat dezelfde twee restschulden: **Roy van der Berg, HUIS 2C: SRD 1.000** (SRD 3.000 huurachterstand + SRD 4.000 schade - SRD 6.000 borg) en **Dennis Linger, HUIS 3A: SRD 9.000** (SRD 15.000 huurachterstand - SRD 6.000 borg). Hun woningen zijn vrij, contracten beëindigd en facturen gearchiveerd; borgverrekening is geen kasuitgave. Roys oude betalingsregeling is via de borgverrekening afgerond. Demo-betaallinks worden bij een reset verwijderd; er worden geen SMS-berichten verstuurd tijdens het seeden.

Onder **Snel toevoegen → Weergave** kiest u **White modus** of **Orange modus**. Orange combineert de lichte basis van White met oranje accenten: een witte of lichtgrijze achtergrond, een boven- en onderbalk in `#F6F7FB`, een oranje logo-icoon en donkerblauwe tekst. Het geselecteerde navigatietabblad is feloranje. Betaalknoppen zijn feloranje met witte tekst; achterstallige huur wordt rood weergegeven. Dit palet geldt ook voor het snelmenu en de beheerpagina's; popupkoppen, kaarten en invoervelden blijven wit. De keuze wordt op dit apparaat bewaard en geldt op mobiel en desktop; White blijft de standaard.

De demotimer is verborgen; automatisch herladen na een demo-reset blijft actief. De mobiele onderbalk bij het financiële overzicht toont geen **Meer**-knop. **Snel toevoegen** blijft bereikbaar vanuit het appartementenselectiescherm.

De mobiele bovenbalk en zoek-/filterbediening gebruiken geen glaseffecten of zachte slagschaduwen, ook niet via Safari's `-webkit-backdrop-filter`. Filter-, bonprinter- en krooniconen zijn 20 px met een vaste lijndikte van 2 px. De statuskleuren van de bonprinter blijven behouden.

In het abonnementsvenster via de kroon staat **Pakket upgraden of downgraden** in **Huidig pakket**. **Betalen** blijft onderaan het venster zichtbaar terwijl de pakket- en factuurgegevens erboven scrollen. Bij meerdere openstaande facturen kiest u in de onderbalk welke factuur u wilt betalen.

Bij **Hoe wilt u betalen?** staan de beschikbare betaalmethoden gecentreerd, ook als alleen contant beschikbaar is. Bankoverschrijving wordt hier niet aangeboden. Ingeschakelde online betaalmethoden sluiten automatisch op deze indeling aan. **Uni5Pay+ QR** opent direct de rode QR-kaart; tijdens het ophalen staat de laadindicator in diezelfde kaart. Op mobiel vult de kaart het scherm, met ruimte voor de veilige schermranden; op desktop blijft dit een popup. De betaling wordt pas verwerkt na een bevestigde betaalstatus.

Voor de Uni5Pay-QR wacht de server langer op een trage betaalpagina. Lukt het ophalen niet, dan probeert de app dit automatisch maximaal twee keer opnieuw voor dezelfde bestaande betaling. Ook de link naar die betaalpagina blijft beschikbaar. Dit geldt voor de medewerkerkiosk, huurderskiosk en de losse registratie-QR. Er wordt geen nieuwe betaling aangemaakt.

Bij **Uni5Pay+** (betaallink), **Mopé** en **Stripe/iDEAL** blijft de kiosk zichtbaar terwijl de provider de betaallink aanmaakt. Daarna opent direct de echte betaalpagina in een nieuw venster, zonder leeg of tijdelijk tussenscherm. Mobiele browsers kunnen dit automatisch openen blokkeren; in dat geval verschijnt een melding met een handmatige betaallink. Stripe-creditcard toont direct het betaalformulier; kaartinvoer en betaalbevestiging blijven nodig. Mislukte aanvragen openen geen betaalvenster en worden nooit als betaald verwerkt.

Op iPhone gebruikt de geïnstalleerde kiosk-PWA een ondoorzichtige, sticky bovenbalk aan de bovenrand van het scherm. Dit is een compatibiliteitsmaatregel tegen de native iOS-scrollrandvervaging, die ook zonder CSS-blur kan verschijnen ([WebKit 329103](https://bugs.webkit.org/show_bug.cgi?id=329103)). De bestaande posities en safe-area-afstanden blijven behouden; gewone browsertabs en desktop gebruiken hun bestaande indeling.

De beheerpagina's binnen de kiosk tonen geen bovenste statistiekkaarten, op mobiel en desktop. Kasgeld is de uitzondering: daar blijven de saldokaarten voor SRD, USD en EUR zichtbaar. Zoekvelden, filters, lijsten en aanmaakknoppen blijven beschikbaar. Statistieken op het gewone beheerdersdashboard blijven ongewijzigd.

In kioskbeheer opent het abonnementsicoon het abonnementsoverzicht, op mobiel schermvullend. **Pakket upgraden of downgraden** opent de bestaande pakketkeuze binnen de kiosk; een wijziging vereist nog steeds bevestiging. **Betalen** bij een abonnementsfactuur opent alleen de bestaande SaaS-betaalmethoden en betaalknop als popup, zonder het abonnementsoverzicht links. Ook deze popup is op mobiel schermvullend. Betaalkeuze, foutmeldingen en bevestiging blijven binnen de kiosk. Voor een externe betaalpagina of bankautorisatie kan de provider tijdelijk overnemen. Hetzelfde tabblad bewaart de kioskcontext in sessieopslag en heropent bij terugkeer de popup met de bestaande transactie, zonder een nieuwe betaling te starten. Alleen de serverbevestiging bepaalt of de factuur betaald is; na bevestiging of sluiten worden de abonnementsmeldingen vernieuwd.

Nieuwe abonnementsperiodes krijgen een afzonderlijke factuur met een eigen referentie, maand/jaar, periode, vervaldatum en betaalstatus. Factureren van dezelfde abonnementsmaand via automatisch factureren, handmatig factureren of activering maakt geen dubbele maandfactuur aan. Een pakketwijziging krijgt een aparte factuur; nieuwe bedragen worden nooit bij een bestaande of betaalde factuur opgeteld. De bestaande facturatiekalender blijft behouden.

Bestaande verzamelfacturen blijven als **Historische verzamelfactuur** beschikbaar, met behoud van bedragen, betalingen, referenties en betalingsregelingen. Een nog open pakketwijziging op zo'n historische factuur moet eerst worden afgehandeld voordat die door een andere wijziging kan worden vervangen; het historische factuurbedrag wordt niet automatisch herschreven. Ook bij herstart worden facturen niet meer samengevoegd. Een reeds in de historie gefactureerde abonnementsmaand wordt niet opnieuw aangemaakt. Nieuwe facturen gebruiken een unieke combinatie van bedrijf en facturatiecode; de database-index hiervoor wordt bij startup aangemaakt zonder historische facturen te wijzigen.

Superadmins kunnen een open of betaalde SaaS-factuur **samen met alle gekoppelde betaalregistraties definitief verwijderen**, na bevestiging van factuurreferentie, bedrijf, periode, bedrag en de gevolgen. De UI stuurt hiervoor `delete_payments=true` en `delete_shared_payments=true` mee. Dit verwijdert ook gedeelde Stripe/Uni5Pay/Mope-transacties in SuriRent, betaalverzoeken, bankafschriften, betalingsregelingen en de SaaS-betaalregistraties die eraan gekoppeld zijn. Ook samengevoegde historische verwijzingen naar de geselecteerde factuur worden verwijderd. Bijbehorende betalingen verdwijnen daardoor uit de betaalhistorie en kasoverzichten, ook wanneer ze bij andere SaaS-facturen horen. Andere facturen zelf en hun bedragen/betaalstatus blijven behouden; verwijzingen naar een verwijderde gedeelde betalingsregeling worden losgekoppeld. Dit is geen archivering, terugbetaling of annulering bij de betaalprovider; een reeds uitgegeven betaallink kan daar nog geldig zijn. Het abonnement, automatische betalingen voor toekomstige facturen en de facturatiekalender worden niet opgezegd; alleen een pakketwijziging die nog op de verwijderde factuur wacht wordt losgekoppeld. Bedrijfsaccounts en huuradministratie worden niet gewist. Een bankafschrift dat in de huuradministratie wordt gebruikt blijft daarvoor bewaard, zonder verwijzing naar de verwijderde SaaS-factuur.

De bevestiging waarschuwt expliciet voor gedeelde betaalgegevens van andere SaaS-facturen. Zonder `delete_shared_payments=true` weigert de API het verwijderen van gedeelde gegevens nog steeds; zonder `delete_payments=true` blijft de eerdere conservatieve API-beveiliging gelden. Factuurverwijdering en financiële schrijfacties gebruiken per-factuur databasevergrendelingen, ook over meerdere app-workers en voor andere facturen waarvan gedeelde betaalgegevens worden verwijderd. Tijdens een lopende verwerking moet de superadmin het daarna opnieuw proberen. Een gedeeltelijk mislukte verwijdering bewaart de identificaties voor herhaalbare opschoning en blokkeert nieuwe betaalverwerking op de betrokken facturen tot de opschoning voltooid is. Bij een achtergebleven vergrendeling na procesuitval moet een beheerder eerst vaststellen dat de betreffende verwerking niet meer loopt. De verwijderpoging en de aantallen verwijderde registraties worden gelogd, zonder de volledige betaalgegevens als archief te bewaren.

Het superadminmenu bevat een **Dashboard** met platformtotalen, inkomsten per valuta, openstaande facturen en aflopende proefperiodes. De cijfers vernieuwen automatisch elke 15 seconden. Bij een geselecteerde bedrijfsscope blijven de platformtotalen globaal; het proefperiodeoverzicht toont alleen het geselecteerde bedrijf. De bestaande startpagina **Bedrijven** blijft ongewijzigd.

De Uni5Pay+-status op het dashboard geldt voor de platforminstelling en controleert elke twee minuten of de openbare website bereikbaar is. Dit controleert niet of de API-sleutel geldig is of betalingen werken. Een uitgeschakelde of onvolledig ingestelde provider wordt apart weergegeven.

Wanneer een superadmin een nieuw bedrijf met een betaald pakket aanmaakt, krijgt het 14 dagen gratis proefperiode zonder automatische abonnementsfactuur. De klant kan in **Mijn abonnement** doorgaan of niet doorgaan; pas na bevestiging van pakket, prijs en periode wordt een factuur aangemaakt. Bij maandpakketten wordt de eerste periode vanaf de bevestiging (of na het einde van de proefperiode, als dat later is) tot de maandultimo naar rato berekend. Daarna geldt de bestaande maandfacturatie. Na afloop van de proefperiode zijn beheerfuncties beperkt totdat de betaling bevestigd is; de huurderkiosk en bestaande huurbetalingen blijven beschikbaar. Gegevens worden niet automatisch verwijderd. Bestaande proefbedrijven blijven hun eerdere regeling behouden.

Voor proefherinneringen is een contact-e-mailadres of een e-mailadres van de eerste bedrijfsbeheerder en een werkende e-mailconfiguratie nodig. Een klant die niet doorgaat krijgt geen abonnementsfactuur en kan later alsnog kiezen om door te gaan. De weergegeven eerste periode begint op de bevestigingsdag, ook als de betaling later wordt bevestigd. Bij bevestiging vóór afloop begint de eerste periode na de proefperiode; als die gedurende een dag afloopt, begint de berekende periode de volgende kalenderdag (Surinaamse tijd).

Op brede schermen staan de superadminpagina's in een inklapbare zijbalk; overige beheerfuncties staan onder **Meer beheer**. Op mobiel blijft de onderste navigatie beschikbaar. De zoekbalk op het dashboard opent het bedrijvenoverzicht met de ingevoerde zoektekst.

De omzetgrafiek toont ontvangen abonnementbetalingen per maand over de laatste zes maanden, inclusief terugbetalingen en apart per valuta. Openstaande bedragen zijn de resterende saldi van open en vervallen facturen, niet de oorspronkelijke factuurtotalen. De verdeling toont actieve abonnementen per pakket; recent aangemelde bedrijven blijven onderdeel van de globale platformcijfers.

Het abonnementsoverzicht toont per factuur het factuurbedrag, betaald en openstaand. **Totaal openstaand** telt alleen de afzonderlijke open saldi op, per valuta; dit is geen nieuwe factuur. Betaalde facturen blijven in de kiosk onder **Betaalde facturen** beschikbaar. Achterstand gaat pas in na de vervaldatum volgens Surinaamse tijd, niet enkele dagen na de start van de factuurperiode. De registratiecheckout rekent alleen het openstaande factuurbedrag af (`balance_due`, anders het factuurtotaal min `paid_amount`), niet opnieuw het volledige totaal na een deelbetaling. Dit sluit aan op het bedrag dat de backend aan de betaalprovider doorgeeft.

Bij bestaande betaalde abonnementen toont het abonnementsvenster via de kroon vanaf het begin van de achterstand een melding met het openstaande bedrag en de resterende respijtperiode. Zeven dagen na het einde van de oudste vervaldag in Surinaamse tijd worden beheerfuncties beperkt. Het abonnementsoverzicht, de beschikbare SaaS-betaalmethoden, profiel en export blijven toegankelijk; de huurderkiosk en huurbetalingen blijven werken. Na een beperking wordt de toegang hersteld zodra alle achterstallige saldi zijn voldaan en de betaling is bevestigd. Ook bestaande achterstanden tellen mee zodra deze versie is uitgerold.

Bedrijf en platform gebruiken elk een eigen **BudgetSMS**-instelling. Vul de gebruikersnaam, numerieke gebruikers-ID, API-handle en afzender in; gebruikersnaam en handle worden versleuteld bewaard. Bestaande bedrijven moeten BudgetSMS zelf instellen: oude aanbiedergegevens worden niet automatisch overgenomen. De verbindingstest simuleert standaard zonder SMS of kosten; uitschakelen verzendt een echte SMS. Het actuele saldo in euro staat in **SMS-status**. Voor nieuwe SMS-berichten worden, indien door BudgetSMS teruggegeven, de kosten en het aantal berichtdelen bewaard.

Onder **BudgetSMS → SMS-sjablonen** kan een bedrijfsbeheerder de bedrijfsberichten aanpassen; de superadmin beheert apart de platformberichten. Velden tussen accolades worden bij verzending vervangen. Herstelcodes en betaal- of ondertekenlinks blijven verplicht; bij documentberichten wordt de beveiligde link automatisch toegevoegd. Voor berichten met een betaallink wordt het sjabloon **Betaallink** gebruikt in plaats van het bericht zonder betaallink. Vrij getypte berichten blijven ongewijzigd. Controleer de lengte: langere teksten kunnen tot extra SMS-delen of een fout leiden. Met **Standaardtekst herstellen** vervalt de aangepaste tekst na opslaan.

Voor automatische afleverstatussen is een publiek bereikbare HTTPS `APP_PUBLIC_URL` nodig. Kies onder BudgetSMS-instellingen **DLR-callback URL tonen** en stel de getoonde URL bij BudgetSMS in als Push DLR-URL, voor elk BudgetSMS-account dat berichten verstuurt. Dezelfde URL werkt voor bedrijf en platform. Nieuwe berichten krijgen een unieke referentie; SuriRent controleert ontvangen meldingen met de BudgetSMS-API voordat een status wordt bijgewerkt. Het openstaande SMS-overzicht ververst automatisch. Oudere berichten zonder referentie kunnen handmatig met **Status ophalen** worden gecontroleerd en hebben niet altijd kosteninformatie. BudgetSMS levert niet voor ieder bericht gegarandeerd een afleverstatus. **Aangenomen is niet afgeleverd** en een onzekere verzending mag niet blind opnieuw worden verstuurd.

De API gebruikt HTTPS met gegevens in de URL; zorg dat uitgaande verzoek-URL's niet worden gelogd. DLR-verzoeken bevatten telefoonnummers en berichtreferenties. De meegeleverde Nginx-configuratie schakelt access logging voor de DLR-route uit en de backend verwijdert de querystring uit zijn accesslog; zorg dat ook externe proxies en loadbalancers de DLR-querystring niet loggen.

Automatische telefoonberichten gebruiken SMS zonder WhatsApp-terugval. SMS-lengte wordt gecontroleerd; verschillende berichttypen staan één of twee segmenten toe. Betaalbewijzen gebruiken een korte link die 30 dagen geldig is; hiervoor moet `APP_PUBLIC_URL` een publiek bereikbare HTTPS-origin zijn. Bij automatisch aangemaakte huurfacturen bevat de SMS zo mogelijk een persoonlijke betaallink met het openstaande totaal. Afzonderlijke e-mail- en pushmeldingen blijven behouden.

Als factuurherinneringen zijn ingeschakeld (`reminder_days_before` groter dan 0), verstuurt de dagelijkse herinneringsloop tussen 09:00 en 10:00 Surinaamse tijd herinneringen vooraf en eenmalig een dringende SMS op de dag na de vervaldatum als de factuur nog openstaat. Dezelfde SMS-poging wordt niet automatisch herhaald. Bij langdurige uitval wordt een gemiste herinneringsdag niet ingehaald.

In de ontgrendelde bedrijfskiosk staat bij een geselecteerd appartement de knop **SMS**. Daarmee kan een medewerker een eigen bericht, factuur, betaalbewijs, herinnering of handtekeningverzoek sturen naar de gekoppelde huurder.

### ID-kaarten scannen met Azure

Maak een [Azure Document Intelligence-resource](https://portal.azure.com/#create/Microsoft.CognitiveServicesFormRecognizer) aan en kopieer **Keys and Endpoint** naar `AZURE_DOCUMENT_INTELLIGENCE_KEY` en `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT` in de serveromgeving of Coolify. Zet de exacte bedrijfs-ID's van de toegestane bedrijven, gescheiden door komma's, in `AZURE_DOCUMENT_INTELLIGENCE_COMPANY_IDS`. Een superadmin vindt de bedrijfs-ID bij **Bedrijven > Beheren**, of via `GET /api/companies` (het veld `id`; niet de slug). Een lege lijst geeft geen enkel bedrijf toegang tot Azure.

Andere bedrijven gebruiken de centrale `GEMINI_API_KEY`; de applicatie kan niet controleren of die bij een gratis of betaald project hoort. Google verbiedt het versturen van persoonlijke gegevens naar de gratis Gemini-dienst; controleer de [voorwaarden](https://aistudio.google.com/docs/terms) en gebruik voor echte ID-kaarten een geschikt betaald project. Bij een Azure-fout of ontbrekende Azure-configuratie wordt niet automatisch naar Gemini overgeschakeld. Een superadmin moet eerst een actief bedrijf selecteren om een ID te scannen.

Voor Gemini gebruikt de ID-scan standaard `gemini-3.5-flash-lite`, met terugval op oudere modellen bij een HTTP 404.

Na een scan toont de app de gebruikte dienst. In de backendlogs staat ook `ID-scan provider`, zonder ID-gegevens of sleutels. Controleer bij een onverwachte Gemini-scan of de bijgewerkte versie is gedeployed en de bedrijfs-ID in de Azure-lijst staat; herstart of redeploy de `app`-service na een wijziging.

De foto wordt naar Azure gestuurd voor verwerking. Controleer de privacyvoorwaarden en de herkenning van de gebruikte ID-kaarten; uitlezen kan fouten bevatten. De gratis Azure-laag heeft beperkingen, waaronder maximaal 4 MB per foto. Raadpleeg de [actuele prijzen](https://azure.microsoft.com/en-us/pricing/details/document-intelligence/).

## Lokale ontwikkeling

### Met Docker Compose

1. Kopieer `.env.example` naar `.env` en vervang de placeholderwaarden door lokale waarden.
2. Omdat de standaard Compose-configuratie geen hostpoorten publiceert, maak je voor lokale browsertoegang een `docker-compose.local.yml` met deze inhoud:

   ```yaml
   services:
     web:
       ports:
         - "8080:80"
   ```

3. Start de stack met de lokale port mapping:

   ```sh
   docker compose -f docker-compose.yml -f docker-compose.local.yml up --build
   ```

4. Open `http://localhost:8080`. De API-healthcheck is beschikbaar op `http://localhost:8080/api/health`.
5. Stop de services met `docker compose -f docker-compose.yml -f docker-compose.local.yml down`. De databasevolume blijft behouden. Om ook de databasegegevens te verwijderen, voeg je bewust `--volumes` toe.

De Compose-stack vereist dezelfde secrets en URL-variabelen als de Coolify-deployment. Gebruik voor lokale ontwikkeling `APP_PUBLIC_URL=http://localhost:8080`, `CORS_ORIGINS=http://localhost:8080` en laat `REACT_APP_BACKEND_URL`, `REACT_APP_MARKETING_HOST` en `REACT_APP_APP_URL` leeg. Publiceer in Coolify geen hostpoort; laat Coolify naar de interne webpoort `80` routeren.

Dagelijkse kassaldo-momentopnames gebruiken MongoDB-transacties. De Compose-configuratie start daarom MongoDB als een single-node replica set; dit biedt geen redundantie. Momentopnames leggen de werkelijke vastlegtijd vast, niet exact de kassastand aan het einde van de dag. Gemiste of mislukte momentopnames worden niet automatisch opnieuw aangemaakt. Voor dagen zonder momentopname toont de kasgeschiedenis een reconstructie, geen vastgelegde historische stand. Zet een bestaande database niet zonder migratie en afzonderlijke validatie om naar een replica set.

### Frontend en backend afzonderlijk

- Frontend: Node.js 22 en npm. In `frontend/`: `npm install`, daarna `npm start` voor de ontwikkelserver of `npm run build` voor een productiebuild.
- Backend: Python 3.11. Installeer `backend/requirements.txt` en start vanuit `backend/` met `uvicorn server:app --reload --host 0.0.0.0 --port 8000`.
- De backend vereist ten minste `MONGO_URL`, `DB_NAME` en `JWT_SECRET`; voor functies voor PDF-beveiliging stel je ook `PDF_AES_PASSWORD` in. Voor afzonderlijke frontendontwikkeling stel je `REACT_APP_BACKEND_URL` in op de backend-origin. Zonder die variabele gebruikt de frontend `/api`; de development-server proxy't dit standaard naar de sandbox (`https://sandbox.surirent.sr`). Voor een lokaal draaiende backend stel je de proxy-target in op `http://localhost:8000`.

## Beheer en onderhoud

- Gebruik Coolify om services te deployen, opnieuw te starten en logs te bekijken.
- MongoDB-data staat in `mongo_data` en blijft bestaan wanneer containers opnieuw worden aangemaakt. Deze volume is **geen back-up**; maak regelmatig afzonderlijke databaseback-ups en test herstel.
- De applicatie-healthcheck staat op `https://<jouw-domein>/api/health`.
- De Nginx-configuratie staat in `frontend/nginx.conf`; de multi-stage Docker-build staat in `Dockerfile`.
- Voer voor backendtests vanuit `backend/` `pytest` uit. Sommige integratie- en regressietests vereisen een bereikbare testdatabase en aanvullende omgevingsvariabelen.

### Registratie

De registratie gebruikt op desktop (vanaf 1024 px) een splitscherm met het
welkomstpaneel links en de registratiekaart rechts. Alle zes stappen blijven
behouden: Bedrijf, Persoon, Account, Pakket, Betaling en Activatie. Op mobiel
blijft de compacte indeling behouden. Dezelfde formulierstatus wordt gebruikt
bij het vergroten of verkleinen van het venster.
De desktopbetaalstap toont het abonnement compact boven de betaalmethoden,
met de betaalknop op hetzelfde scherm. De vier betalingszekerheden staan
linksonder in het welkomstpaneel; op mobiel blijven ze bij de betaalmethoden.
De creditcardpopup bij registratie toont direct het witte betaalformulier met
een sluitknop rechtsboven, zonder aparte beveiligingsbanner. Het besteloverzicht
toont SuriRent-software voor verhuurbeheer en boekhouding in plaats van een
vastgoedfoto, in de oranje/donkerblauwe huisstijl. Kaartgegevens blijven in Stripe Payment Element;
de EUR-afrekening, optioneel bewaren van de kaart en serverbevestiging blijven
behouden. De ingesloten kioskcheckout houdt zijn bestaande indeling.
De gewone Uni5Pay-betaallink gebruikt dezelfde witte registratiepopup met
software-overzicht, Uni5Pay-logo en resterend factuurbedrag. De achtergrond
wordt wazig en gedimd. Het automatisch openen van de externe Uni5Pay-betaalpagina
en de bestaande servercontrole blijven ongewijzigd; de aparte QR-popup blijft rood.
Mopé gebruikt bij registratie dezelfde witte popup met het Mopé-logo,
software-overzicht en resterend factuurbedrag. Het automatisch openen van Mopé,
de betaalstatuscontrole en de bestaande kioskweergave blijven behouden.
Ook iDEAL gebruikt dezelfde witte registratiepopup, met iDEAL-branding,
software-overzicht en de EUR-afrekening. De echte Stripe Payment Element,
bankdoorverwijzing, retour-URL en serverbevestiging blijven behouden.
Bankoverschrijving gebruikt eveneens deze popupstijl, met bankgegevens en de
upload van betaalbewijs rechts en factuur- of termijninformatie links.
Het getoonde bedrag volgt het bestaande openstaande saldo of de eerstvolgende
onbetaalde termijn; kopiëren en automatische of handmatige bewijscontrole blijven behouden.
De aparte keuze **Uni5Pay+ QR-code** toont bij een bijgewerkte backend
(`hosted_qr_supported`) in de registratiepopup de echte app-QR van dezelfde
betaallink. De gewone Uni5Pay-betaallink blijft daarnaast beschikbaar.
Zonder backendupdate staat de QR-keuze uit met **Backendupdate vereist**.
Voor de QR wordt alleen
die publieke betaalpagina gelezen; er wordt geen aparte QR-betaling aangemaakt.
De verificatie blijft via `transaction_verify_link` lopen. Als de providerpagina
wijzigt of de QR niet kan worden gelezen, verschijnt een foutmelding met een link
naar dezelfde betaling. Oudere backends en de kiosk houden hun bestaande
doorverwijzing.

### Medewerkerkiosk op kleine schermen

Op smalle schermen gebruikt het financieel overzicht een compact betaalpaneel.
De knop **Volgende** blijft boven de vaste onderbalk; lange financiele details
scrollen binnen hun eigen paneel. Op zeer lage schermen kan ook de
factuurselectiekaart scrollen, zodat facturen en het bedragtoetsenbord bereikbaar
blijven zonder de knoppen te verkleinen. Dit werkt ook in de Android-APK;
oudere WebViews krijgen een viewport-hoogtefallback.

Op desktop-aanraakschermen zijn de kioskbedieningen groter en kunnen schuifbare
lijsten met een vinger worden bewogen. Veeg op het appartementsoverzicht naar
links of rechts om van pagina te wisselen. Tekstvelden gebruiken het
schermtoetsenbord van het apparaat; dat moet op het apparaat zijn ingeschakeld.
De mobiele kioskweergave blijft ongewijzigd.

### Gekoppeld klantenscherm

Open in de medewerkerkiosk **Snel toevoegen > Klantenscherm** en maak een koppeling
met een herkenbare kassanaam. Open de link in een apart venster op een tweede
Windows-monitor, of scan de koppel-QR met de eigen klanttablet. De beperkte vaste
koppeling hoort bij het ingelogde account en bedrijf, niet bij het apparaat of
browsertabblad; deel deze niet met huurders. Dezelfde beheerder of kioskmedewerker
krijgt op ieder apparaat automatisch dezelfde koppeling terug. De laatst geopende
kiosk neemt het klantenscherm over; het vorige apparaat stopt met publiceren en
ontvangt geen nieuwe betaalkeuzes. Andere accounts houden hun eigen klantenscherm.
Bij overname wordt het vorige huurderscherm gewist en volgt het klantenscherm de
nieuwe kiosk. Er wordt geen betaalverzoek gekopieerd of opnieuw gestart.
De koppeling blijft geldig totdat het account deze vanuit de actieve kiosk intrekt. Het
klantenscherm bewaart de toegang in de browser, ook na opnieuw openen. Houd het
kassavenster open voor live synchronisatie. Gebruik HTTPS buiten de lokale
ontwikkelomgeving.

Voor een klantenscherm-APK kan `https://app.surirent.sr/klantenscherm` als vast
startadres worden gebruikt. Open de app op de terminal, kies **QR-code scannen**
en scan de koppel-QR op de kassa. Als de camera niet beschikbaar is, kan de
volledige koppeling ook worden geplakt. Na controle wordt de koppeling in de
browseropslag van de terminal bewaard; opnieuw openen van het vaste startadres
herstelt haar. Gebruik HTTPS en geef de browser of Android-WebView cameratoegang.
Bij een verbroken of ingetrokken koppeling kan op het scherm opnieuw gekoppeld
worden; een netwerkstoring verwijdert de bestaande koppeling niet automatisch.
De APK of WebView moet browseropslag behouden en cameratoegang ondersteunen.

De aparte Android-variant `customerDisplay` in `android` bouwt
`SuriRent-Klantenscherm-Kiosk-1.0.0.apk`, met het klantenscherm-icoon en package
`sr.surirent.customerdisplay`. Deze kan naast de huurders-APK worden
geinstalleerd. Beide apps openen beeldvullend; gebruik Android-scherm vastzetten
of apparaatbeheer voor echte apparaatvergrendeling. Zie `android/README.md`
voor de buildinstructies.

### Windows-installer publiceren

In **Superadmin → Instellingen → Windows-app (EXE)** kun je een Windows-installer
van maximaal 300 MB uploaden, met versienummer en optionele releasenotities.
De upload gebeurt in stukken van 1 MB; de bestanden worden in MongoDB GridFS
opgeslagen, apart van de Android-APK's. Na succesvolle verwerking verschijnt de
nieuwste actieve versie op `/app/download`, niet in de footer van de marketingwebsite.
Verwijderen van die versie haalt haar uit de downloadlijst; een eventuele oudere
actieve versie wordt dan weer aangeboden. Alleen superadmins kunnen publiceren
of verwijderen. De publieke download vereist geen account.

De downloadpagina toont eerst alle downloadknoppen: Beheerder, daarna
Huurderskiosk en Klantenscherm als compacte downloadkaarten, zonder screenshots
of installatiegalerijen. De installatiehulp voor Beheerder staat onder de downloads;
de app-screenshots met voorbeeldgegevens zijn daar apart uitklapbaar.
De Windows-preview van Beheerder toont het startdashboard met appartementkaarten,
niet het losse venster Overzicht.
De pagina gebruikt dezelfde warme achtergrond, paginabreedte en kopstijl als de
homepage, met bovenaan directe links naar de drie apps en iPhone/iPad.
Naast de downloadintroductie staat een kleine laptop- en telefoonvisual met de
huidige Beheerder-app en voorbeeldgegevens. Beide schermbeelden zijn vergrootbaar.
Alleen bij Beheerder staan direct zichtbare installatiehandleidingen voor
Windows EXE en Android APK met echte schermbeelden
in `frontend/public/marketing/download`. De Windowsbeelden tonen de welkomst- en
mapkeuzepagina zonder installatie op de opnamecomputer; de Androidbeelden zijn
gemaakt met de pakketinstaller in een Android 15-emulator. De kioskkaarten tonen
korte downloadknoppen met versie en bestandsgrootte; extra bedienings- en
installatietips zijn uitklapbaar. De iOS/PWA-instructies
staan apart onder de apps; echte Safari-screenshots worden later toegevoegd.

De aparte kaart **Huurderskiosk voor Windows (EXE)** publiceert de
`SuriRent-Huurder-Setup`-installer. Deze heeft een eigen versielijst, downloadknop
op `/app/download`, onafhankelijk van de beheerders-EXE en APK. De footer bevat
geen APK- of EXE-downloadknoppen.
De publieke routes zijn `/api/public/huurder-exe/latest` en
`/api/public/huurder-exe/download`. Bestaande beheerdersreleases blijven beschikbaar.
De huurdersapp opent `https://app.surirent.sr/kiosk/huurder` in app-kioskmodus.
Vier keer Esc binnen drie seconden verlaat het volledige scherm; nogmaals vier
keer sluit de app. Dit is geen volledige Windows-vergrendeling.

De aparte kaart **Klantenscherm voor Windows (EXE)** publiceert
`SuriRent-Klantenscherm-Setup-1.0.0-x64.exe` met versienummer `1.0.0`.
Deze heeft een eigen versielijst en een zelfstandig **Klantenscherm**-blok op
`/app/download`, met het klantenscherm-icoon en de Windows-downloadknop.
De publieke routes zijn `/api/public/klantenscherm-exe/latest` en
`/api/public/klantenscherm-exe/download`. De beheer- en huurdersdownloads blijven
gescheiden; er komen geen downloads in de footer. De app opent
`https://app.surirent.sr/klantenscherm` en heeft dezelfde vier-Esc-bediening.
Rol de backend en frontend uit voordat je de EXE via de nieuwe kaart uploadt.

### Klantenscherm-APK publiceren

In **Superadmin → Instellingen → Klantenscherm voor Android (APK)** kun je
`SuriRent-Klantenscherm-Kiosk-1.0.0.apk` uploaden met versienummer `1.0.0` en
optionele notities. Na succesvolle verwerking verschijnt de Android-download
naast de Windows-EXE in het aparte **Klantenscherm**-blok op `/app/download`.
De APK heeft eigen MongoDB-collecties en een GridFS-bucket; beheer- en
huurdersdownloads blijven gescheiden. De footer bevat geen downloadknoppen.
De publieke routes zijn `/api/public/klantenscherm-apk/latest` en
`/api/public/klantenscherm-apk/download`. Alleen superadmins kunnen uploaden
of verwijderen. Rol eerst de backend en frontend uit en upload daarna de APK.

### Huurderskiosk voor Android bouwen

In **Superadmin → Instellingen → Huurderskiosk voor Android (APK)** kun je
`SuriRent-Huurder-Kiosk-1.0.0.apk` uploaden met versienummer `1.0.0` en optionele
notities. Na succesvolle verwerking verschijnt de nieuwste actieve huurders-APK
in het aparte **Huurderskiosk**-blok op `/app/download`, naast de huurders-EXE.
De beheerders-APK en Windows-releases blijven ongewijzigd; de footer bevat geen
downloadknoppen. Huurders-APK's hebben eigen MongoDB-collecties en een GridFS-bucket.
De publieke routes zijn `/api/public/huurder-apk/latest` en
`/api/public/huurder-apk/download`. Alleen superadmins kunnen uploaden of verwijderen.

De aparte Android-app in [`android`](android/README.md) opent dezelfde huurderskiosk
met het huurder-icoon, eigen appopslag en een beeldvullend scherm. NFC, QR-camera's,
bestanden kiezen en HTTPS-betaalvensters worden ondersteund. Android-scherm
vastzetten of apparaatbeheer blijft nodig voor vergrendeling van het apparaat.
Zie de Android-handleiding voor het bouwen van de ondertekende APK en het bewaren
van de signeersleutel voor toekomstige updates.

Bestaande, tabbladgebonden koppelingen worden eenmalig aan het account gekoppeld
wanneer de oorspronkelijke kiosk met de update wordt geopend. De bestaande
klanttabletlink blijft daarbij ongewijzigd. Een oude medewerkersessie zonder
eenduidige accountidentiteit moet eerst opnieuw inloggen. Nieuwe koppelingen worden
meteen op accountniveau opgeslagen; een unieke database-index voorkomt dubbele
koppelingen bij gelijktijdig aanmaken. De klanttablet-token is versleuteld opgeslagen
om dezelfde link op een ander apparaat te kunnen tonen, naast de verificatiehash.
Wanneer zo'n sessie Kiosk Beheer niet mag openen (HTTP 401), toont het foutscherm
**Opnieuw inloggen** in plaats van dezelfde sessie eindeloos opnieuw te proberen.
Alleen na een bewuste klik wordt uitgelogd en het inlogscherm van hetzelfde
bedrijfsportaal geopend. Andere opstartfouten behouden **Opnieuw proberen**.

Het scherm toont eerst **Welkom bij [bedrijfsnaam]**, daarna het financiële
overzicht, de live factuurselectie en het gekozen bedrag. Bij de betaalkeuze kan
de huurder zelf een beschikbare betaalmethode kiezen. De medewerkerkiosk maakt
het betaalverzoek aan en deelt alleen het bijbehorende QR-/betaalscherm; de
klanttablet ontvangt geen kiosk-login, PIN, beheergegevens of algemene API-toegang.
Kaartgegevens worden op het klantenscherm via Stripe ingevoerd, niet bij de kassa.
De schermen synchroniseren via de backend, ook tussen verschillende apparaten.
Het klantenscherm gebruikt overal de naam van het gekoppelde bedrijf. De
schermvullende kioskweergave sluit aan op de huurderskiosk: een oranje achtergrond,
witte afgeronde kaarten, donkere tekst en dezelfde typografie. Financieel overzicht
en te betalen bedrag staan op grote schermen naast elkaar, op kleinere schermen
compact boven elkaar. Bedrag, betaalkeuze en navigatie blijven bereikbaar zonder
een scrollende hoofdpagina. Het overzicht gebruikt het actuele kassabedrag en
verzint geen maandhuur of servicekosten die niet zijn doorgegeven. Facturen tonen
echte vervaldata, achterstand en komende termijnen; vorige/volgende-knoppen
maken alle posten bereikbaar als ze niet tegelijk passen. Een factuur aantikken
opent alleen de details, niet een nieuwe selectie of betaling. Tijdens betalen
kan de klant facturen bekijken en terugkeren naar hetzelfde betaalverzoek.
Kaartinvoer krijgt de volledige werkruimte; uitsluitend het beveiligde
Stripe-invoerveld kan intern scrollen als de provider extra invoer vereist.
Externe bankpagina's hebben hun eigen indeling. De klant kan niet uitloggen uit
de kassa of huurdersportaalfuncties zoals onderhoud en geschiedenis openen.

Alleen de medewerker bevestigt ontvangen contant geld. Online betaling wordt
door de bestaande providercontrole geverifieerd en door de kiosk geboekt; pas
daarna verschijnt op beide schermen de ontvangstbevestiging. Een klantkeuze is
geen betaalbevestiging. Een gesloten of ontkoppeld scherm annuleert geen al
aangemaakt betaalverzoek. Bij verbindingsverlies verdwijnen klantgegevens van het
klantenscherm; betaal niet opnieuw wanneer een betaling mogelijk al is uitgevoerd.
De bestaande beperking bij onvolledige Uni5Pay-QR-verificatie blijft van kracht.

Hiervoor moeten **zowel frontend als backend** worden uitgerold. De nieuwe routes
staan in `backend/routes/customer_displays.py`; de backend bewaart een verificatiehash
en een versleutelde kopie van het koppelgeheim, en begrenst klantcommando's tot de actuele betaalkeuze. Bij opstarten
verwijdert de backend de oude vervaldatum van bestaande koppelingen, zodat ook die
niet meer automatisch verlopen. Al eerder verwijderde koppelingen moeten opnieuw
worden aangemaakt. Schermstatus veroorzaakt geen administratieve live-refresh/broadcast.

### Uni5Pay+ voor kiosks

Onder **Instellingen > Betaalmethoden > Uni5Pay+ (QR & betaallink)** koppelt elk
bedrijf zijn eigen test- en live-API-key. Begin in testmodus; lege sleutelvelden
behouden de opgeslagen, versleutelde sleutels. De SaaS-koppeling van de
superadmin blijft hiervan gescheiden.

De pakketlimiet `allow_uni5pay` bepaalt de beschikbaarheid, standaard bij
Professional en Lifetime. Na activering verschijnen QR en betaallink in beide
kiosks bij SRD-betalingen. **Uni5Pay+ QR** maakt een hosted betaallink aan en toont
de echte Uni5Pay-app-QR daarvan direct in de rode popup, ook op het gekoppelde
klantenscherm. De QR-keuze verschijnt pas als de backend `hosted_qr_supported`
meldt. Dit gebruikt niet de oude directe `qrcode_get`-route.
Kan de QR niet worden opgehaald, dan blijft dezelfde betaling bewaard en toont
de popup een foutmelding en de oorspronkelijke betaalpagina als alternatief;
het klantenscherm toont dan een camera-QR naar diezelfde betaalpagina.
QR-betalingen behouden boekingsmethode `uni5pay_qr`, maar worden bij de provider
gecontroleerd via `transaction_verify_link`. Bestaande directe QR-transacties
blijven via hun oorspronkelijke route controleerbaar; onvolledige bevestigingen
blijven geblokkeerd.
De server verifieert bedrag, valuta en transactie
bij Uni5Pay voordat de betaling of termijn wordt geboekt. Stel een publieke
HTTPS-origin in via `APP_PUBLIC_URL` voor terugkeer en statusnotificaties.

De Uni5Pay+-betaallink opent in een apart tabblad. Bij terugkeer sluit dit
betaalvenster automatisch, zodat de oorspronkelijke kiosk de bestaande betaling
kan afronden. Blokkeert de browser automatisch sluiten, dan opent de gewone kiosk
of huurderskiosk opnieuw. De retourroute zelf bevestigt of boekt geen betaling;
dat blijft afhankelijk van de geverifieerde betaalstatus.

### Huur betalen via SMS

Open het factuuroverzicht van een huurder en kies **SMS-betaallink versturen**.
Selecteer de openstaande facturen en bevestig verzending naar het opgeslagen
telefoonnummer. Het bedrijf moet SMS-verzending en minstens een gelicentieerde
online betaalmethode hebben ingesteld. De SMS-afleverstatus staat in de bestaande
SMS-geschiedenis; aangeboden betekent niet automatisch afgeleverd.
Ook **Betalingsherinnering > SMS** voegt standaard een persoonlijke betaallink
toe voor de openstaande, niet-toekomstige facturen uit die herinnering. De optie
kan worden uitgeschakeld voor een gewone herinnerings-sms. Een actieve online
betaalmethode is nodig voor de link; inclusief eventuele extra tekst blijft het
bericht beperkt tot twee SMS-delen. Bij facturen in meerdere valuta kiest de
verzender welke valuta in het SMS-bedrag staat; de persoonlijke link toont ook
de overige valuta. Bij automatische factuurmeldingen en
herinneringen wordt waar mogelijk ook een betaallink toegevoegd. Nieuwe handmatige
en historische facturen beginnen met een betaald saldo van nul; beschikbaar tegoed
kan daarna worden verrekend. Bij oudere facturen met een onbekend betaald saldo
wordt geen automatisch totaal geraden.

De persoonlijke `/huur/<token>`-link vereist geen login. Nieuwe gewone huurlinks
blijven geldig totdat een beheerder ze intrekt of de huurder wordt gearchiveerd.
Bij het opstarten wordt de laatst aangeboden, nog geldige gewone huurlink per
actieve huurder blijvend gemaakt; al verlopen of ingetrokken links worden niet
opnieuw geactiveerd. Oudere links behouden hun oorspronkelijke vervaldatum.
Een onzekere berichtverzending wordt niet automatisch herhaald.
Hij biedt de bedrijfseigen Mopé-, Uni5Pay+-betaallink-, creditcard- en
iDEAL-koppelingen aan, voor zover geactiveerd. Stripe rekent om naar EUR volgens
de bestaande bedrijfskoppeling; de huurfactuur behoudt haar oorspronkelijke valuta.
De huurder kan alle of één of meer openstaande facturen kiezen; volledig betaalde
facturen met een saldo van nul staan niet in de keuzelijst. De laatst aangeboden
gewone huur-betaallink toont ook later aangemaakte openstaande facturen van dezelfde
huurder en hetzelfde bedrijf, afzonderlijk per valuta. De huurder kiest één valuta
per betaling; bedragen worden nooit samengevoegd. Uni5Pay blijft alleen voor SRD
beschikbaar. Zolang een betaling wordt gecontroleerd kan een andere valuta pas
worden gekozen nadat die betaling is afgerond of, bij Uni5Pay, een nieuw verzoek
is voorbereid. Eerdere links blijven beperkt tot hun oorspronkelijke facturen.
Bij een onbekend factuursaldo kan geen nieuwe betaling worden gestart.
Na een bevestigde betaling blijven overige openstaande facturen via dezelfde
geldige link beschikbaar.
Directe Uni5Pay-QR wordt hier niet aangeboden zolang volledige verificatie ontbreekt.
De SaaS-betaalaccounts van de superadmin worden niet gebruikt.

Alleen een server-side bevestigde providerbetaling wordt op de geselecteerde
huurfacturen geboekt. De achtergrondcontrole loopt ook door nadat de browser is
gesloten. Dubbele aanvragen hervatten dezelfde betaling. Eerdere Uni5Pay-verzoeken
kunnen naast een nieuw verzoek nog worden betaald en worden afzonderlijk gevolgd.
Een online ontvangen bedrag boven het
resterende saldo wordt niet als huurderskrediet geboekt, maar als mogelijke dubbele
ontvangst onder betalingsaandachtspunten getoond voor controle en handmatige
terugbetaling. Pas nadat de beheerder die terugbetaling zelf bij de provider heeft
uitgevoerd, kan deze onder betalingsaandachtspunten als handmatig terugbetaald
worden bevestigd; SuriRent voert daarbij geen terugbetaling uit. Na verwerking
toont de checkout het bonnummer en een afdrukbaar betaalbewijs. Bij onzekere
creatie of verwerking blokkeert de checkout nieuwe
betalingen en vraagt zij om controle door de verhuurder; betaal dan niet opnieuw.
Test- en livemodus volgen de bestaande bedrijfsinstellingen.

Onder **Betalingen > Online huurbetalingen bekijken**, ook in het beheermenu van
de kiosk, ziet de beheerder lopende
betaalverzoeken en eventuele aandachtspunten. Stripe-verzoeken kunnen daar worden
geannuleerd; andere providers vereisen controle of annulering bij de provider zelf.
Gebruik **Status controleren** om de providerstatus opnieuw op te vragen.
Het overzicht blijft zichtbaar en heeft geen knop meer om het te verbergen.
Het overzicht toont voor een heropende checkout het actuele openstaande saldo.
Afgesloten Uni5Pay-pogingen worden op de achtergrond gecontroleerd; een ontvangen
betaling die nog controle vereist blijft als aandachtspunt zichtbaar.
Beheerders kunnen een geldige SuriRent-betaallink op verzoek tonen en kopiëren;
nieuwe links worden daarvoor versleuteld opgeslagen. Bij oudere links kan de
beheerder de oorspronkelijke sms-link eenmalig koppelen: die moet bij het
betreffende betaalverzoek horen en blijft ongewijzigd. De persoonlijke link geeft
toegang tot de betaalpagina en mag alleen met de huurder worden gedeeld.
Een beheerder kan een gewone huur-betaallink hier intrekken. Dit voorkomt nieuwe
betaalacties via die SuriRent-link, maar annuleert geen providerpagina's; eerder
gestarte betalingen blijven gecontroleerd worden.
Nadat alle pogingen zijn verwerkt, verdwijnt de checkout uit deze lijst met
actieve verzoeken; de betaalregistraties blijven in de betalingshistorie staan.
Bij Uni5Pay toont dit overzicht het bij aanmaken ontvangen `extOrderNo`, indien
beschikbaar, apart van de interne SuriRent-referentie. Een betaallink kan meerdere
ordernummers hebben: controleer het juiste nummer en de annulering bij Uni5Pay.
Bij een lopend online verzoek voor gewone huurfacturen kan na een expliciete
waarschuwing toch contant worden geregistreerd. De online betaling blijft
gecontroleerd worden; voor Stripe probeert het systeem het verzoek te annuleren.
Dit geldt ook voor oudere huurverzoeken die de facturen met de checkout-ID
hebben gereserveerd; een niet-herkende of gewijzigde reservering blijft geblokkeerd.
Na een bevestigde contante betaling op een gewone huurfactuur sluit SuriRent het
bijbehorende Uni5Pay-verzoek intern af. De oorspronkelijke SMS-link toont direct
de actuele factuurstand en een nieuwe betaaloptie voor het resterende saldo.
De huurder kiest de betaalmethode en bevestigt zelf het starten van de nieuwe
betaling; er wordt geen extra SMS verstuurd. Bij een lopend Uni5Pay-verzoek kan
de huurder ook bij een ongewijzigd saldo expliciet **Nieuwe betaling voorbereiden**
kiezen. De oude Uni5Pay-pagina kan actief blijven: betaal niet via beide pagina's.
Bij een saldo van nul is er geen nieuwe betaling.
Een oncontroleerbare factuurstand blokkeert een nieuwe poging.
Staat een geselecteerde factuur nog op een ander Uni5Pay-verzoek, dan kunnen onder
bepaalde voorwaarden ook meerdere openstaande Uni5Pay-pogingen samen naar de
blijvende link worden overgedragen. Iedere poging behoudt haar eigen facturen en valuta. De huurder
bevestigt eerst dat niet via beide providerpagina's wordt betaald; oude
providerpagina's kunnen immers actief blijven en worden gecontroleerd. Een nog
geldige oudere SuriRent-link behoudt haar oorspronkelijke vervaldatum en facturen;
ook daarmee kan de huurder een nieuwe betaling starten. Een andere lopende
betaling moet eerst worden gecontroleerd. Een ander actief type betaalverzoek of
een onzekere overdracht blijft geblokkeerd en kan controle door de verhuurder
vereisen.

Intern afsluiten annuleert de oude Uni5Pay-pagina niet. Eerdere verzoeken worden
ook na verloop van de SuriRent-link op de achtergrond gecontroleerd.
De factuurreservering blijft tijdens de geldigheid van
de SuriRent-link beschermd; na afloop kan deze worden vrijgegeven terwijl oude
Uni5Pay-verzoeken verder worden gevolgd. Een latere ontvangst die niet veilig
automatisch kan worden toegewezen, bijvoorbeeld door een ander actief verzoek,
krijgt de status **Controle nodig**. De cashwaarschuwing blijft ook na afloop
gelden zolang een eerder Uni5Pay-verzoek nog kan worden betaald. Een door Uni5Pay
gemelde mislukking of annulering zonder bevestigde definitieve afsluiting vereist
controle en geldt niet als bewijs dat een pagina niet meer kan worden gebruikt.
De verificatie registreert één bevestigde ontvangst per Uni5Pay-link. Als Uni5Pay
meerdere afzonderlijke betalingen op dezelfde link toestaat, zijn aanvullende
transactiegegevens van de bank nodig om die afzonderlijk te herkennen.
Een niet-bevestigde annulering betekent dat de huurder alsnog online kan betalen.
Bij een onzekere status of verwerking die controle vereist blijft de reservering
geblokkeerd; neem dan geen tweede betaling aan. Dit geldt ook voor termijnen van
een betalingsregeling met gekoppelde facturen. Bij een latere online ontvangst
wordt eerst het resterende saldo van die facturen betaald en alleen een overschot
voor controle en handmatige terugbetaling gemarkeerd. Termijnen zonder gekoppelde
facturen blijven bij een lopende online betaling geblokkeerd. Ook oudere reeds
gestarte termijnverzoeken zonder de benodigde factuurkoppeling blijven geblokkeerd.
Een door SuriRent afgeleid verlopen Mopé-verzoek geldt niet als bevestigde
annulering: dit blijft voor controle gereserveerd.

Na een volledig geboekte betaling ontvangen kiosk, beheer en huurdersportaal
direct een live-ververssignaal via de bestaande bedrijfskanalen. Mislukte
live-updates worden opnieuw geprobeerd zonder de betaling opnieuw te boeken.
De achtergrondcontrole wacht vijf seconden tussen rondes en controleert maximaal
vijf checkouts tegelijk, zodat een trage provider niet alle andere controles blokkeert.

## Mappenstructuur

```text
.
├── backend/             FastAPI-app, routes, services en tests
├── frontend/            React-app en Nginx-configuratie
├── Dockerfile           Multi-stage frontend- en backend-images
├── docker-compose.yml   Coolify-/Docker Compose-services
├── .env.example         Voorbeeld van deployment-omgevingsvariabelen
└── DEPLOYMENT.md        Beknopte Coolify-deployhandleiding
```

## PIN-terminal (POS Connector)

Instellingen → **PIN-terminal**: terminal toevoegen (`http://<ip>:<poort>`), koppelen met de 6-cijferige code (5 minuten geldig), verbinding testen en huurfacturen met pinpas betalen. Het bedrag komt altijd uit de openstaande facturen op de server; alleen status `SUCCESS` boekt een goedgekeurde PIN-betaling (idempotent). Bij `TIMEOUT` nooit opnieuw afrekenen: eerst de status controleren. Void/refund/dagafsluiting vereisen een beheerder (dagafsluiting: eigenaar), bevestiging en reden. Alles wordt gelogd in `pos_audit_logs`.

- De terminal is alleen via het lokale netwerk bereikbaar. Daarom draait in de winkel de **SuriRent POS Bridge** (Windows-installer) op een PC in hetzelfde netwerk als de terminal. De bridge verbindt uitgaand met de webapp (geen open poorten/VPN), haalt opdrachten op en stuurt ze naar de terminal-agent. Bouwen: `cd desktop; npm install; npm run build:posbridge` → `desktop\dist-posbridge\SuriRent-POS-Bridge-Setup-1.0.0-x64.exe`.
- Instellen: Instellingen → PIN-terminal → *Sleutel maken* (wordt één keer getoond) → app installeren, openen en webapp-adres + sleutel invullen (de sleutel wordt versleuteld bewaard). De app draait in de taakbalk en start automatisch met Windows. Een terminal met "Via lokale bridge" gebruikt als adres het LAN-adres van de agent gezien vanaf de bridge-PC. Is de bridge offline, dan faalt een opdracht na 20 seconden en wordt er nooit later alsnog afgerekend. De bridge weigert niet-lokale adressen.
- Kiosk: staat er een gekoppelde, bereikbare terminal (bij een bridge-terminal: bridge online), dan start de PIN-kaart in de kiosk direct de pinbetaling (`/api/pos/kiosk/*`). Alleen `SUCCESS` boekt de betaling; bij een afwijkend bedrag valt de kiosk terug op de handmatige PIN-flow. Alleen voor facturen zonder afbetalingsplan; de huurders-kiosk is nog niet aangesloten.
- Lokaal testen zonder terminal: `python backend/pos_mock_agent.py 8081`, voeg terminal `http://127.0.0.1:8081` toe, koppelcode `123456`. Bedrag eindigend op `.99` = mislukt, `.98` = blijft hangen.
- Terminalmodel en agent-compatibiliteit (PAX/SUNMI) moeten door de leverancier worden bevestigd. Callbacks en bonprint zijn niet gebouwd (er wordt gepolld).
