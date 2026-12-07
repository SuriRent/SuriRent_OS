# Bonregels — instructies voor printers (KT-V520 / Bluetooth)

Elk printbericht (`PRINT_RECEIPT` lokaal via de APK-brug, `REMOTE_PRINT` via WebSocket) bevat:

- `lines`: kant-en-klare bonregels `{text, align: "left"|"center", bold, size: "normal"|"large"}`, 32 tekens per regel (58mm) of 48 (80mm). Print deze 1-op-1.
- `template: "lines"` (kasbon, financieel overzicht, salarisbon): print uitsluitend `lines`, niet het betalingssjabloon.
- Salarisuitbetalingen sturen `receipt_type: "salary"` via `REMOTE_PRINT` naar actieve gekoppelde kioskprinters. Een aangeboden opdracht is nog geen bevestiging dat de bon is afgedrukt.
- Nutsrekeningen sturen een gecombineerde betaalopdracht met `receipt_type: "utility_order"` en `template: "lines"` naar actieve gekoppelde kioskprinters. Deze bon is geen betalingsbewijs; een aangeboden opdracht is geen bevestiging van een afdruk.
- De SMS-link en het kioskvoorbeeld tonen de grafische betaalopdracht. De bestaande printerbrug ondersteunt tekstregels; de afdruk heeft daarom dezelfde gegevens en indeling in een smallere tekstversie.
- Betalingsvelden (betalingsbon): `bedrijfsnaam`, `adres`, `telefoon`, `kwitantie`, `datum`, `naam`, `huurder_telefoon`, `medewerker`, `appartement`, `vestiging`, `omschrijving`, `bedrag`, `openstaand`, `outstanding_after`, `methode`, `opmerking`.

De werknemer ontvangt de salarisbon via een persoonlijke SMS-link die 30 dagen geldig is. Hiervoor zijn een telefoonnummer, ingeschakelde Messente-SMS en een publieke HTTPS-apporigin nodig. Onbevestigde verzendingen worden niet automatisch opnieuw verstuurd om dubbele berichten te voorkomen. Bij terugdraaien worden nog niet gestarte verzendingen geannuleerd; een al verzonden bon toont dat de uitbetaling is teruggedraaid.

Geselecteerde medewerkers ontvangen de betaalopdracht via een persoonlijke SMS-link met dezelfde geldigheidsduur en vereisten. De opgeslagen opdracht bewaart de rekeninggegevens en bedragen van het moment van aanmaken. Handmatig betaald markeren verandert het kasgeld niet. Controleer onbevestigde sms- of printopdrachten voordat een nieuwe opdracht wordt gemaakt.

De betaalopdracht-SMS spreekt iedere medewerker bij naam aan. Afhankelijk van de naam en de lengte van de link kan het bericht uit meerdere SMS-delen bestaan, met een maximum van vier.

Een betaalopdracht kan uit de geschiedenis worden verwijderd zodra de verwerking niet meer bezig is. De opdracht blijft op de achtergrond bewaard voor bestaande bonlinks en om dubbele verzending bij een herhaling te voorkomen. Rekeningen, hun betaalstatus en eerder verzonden berichten of printopdrachten veranderen niet; bonlinks behouden hun oorspronkelijke geldigheidsduur.

Een nieuwe kasuitgave in de categorie **Nutsvoorzieningen** koppelt alle op dat moment openstaande nutsrekeningen. Het bedrag moet in SRD exact gelijk zijn aan het getoonde totaal. De rekeningen worden in het overzicht als betaald getoond; dit is alleen een boeking en voert geen betaling, SMS of afdruk uit. Bij het verwijderen van de gekoppelde kasmutatie worden die rekeningen weer opengezet. Het bedrag, de valuta en categorie van een gekoppelde mutatie kunnen niet worden gewijzigd; verwijder de mutatie en boek opnieuw.

## Optioneel veld `openstaand_periode`

- Type: tekst, bv. `"Aug, Sep 2026"` of `"Dec 2026, Jan 2027"`.
- Wordt alleen meegestuurd als er na de betaling nog een bedrag openstaat (`outstanding_after > 0`) én er openstaande maanden bekend zijn.
- **Aanwezig** → onder het bedrag (regel `BETAALD`) komt in plaats van de regel `Openstaand: SRD …`:

```
Nog openstaand:          (vet)
SRD 3.000,00             (vet)
Maand(en): Aug, Sep 2026
```

  Langere periodes lopen door op de volgende regel (max. 32 tekens per regel).
- **Afwezig** → de bon blijft ongewijzigd (regel `Openstaand: SRD 0,00`).

In `lines` is dit blok al verwerkt. Een APK die een eigen sjabloon gebruikt, moet `openstaand_periode` zelf op dezelfde manier tonen.
