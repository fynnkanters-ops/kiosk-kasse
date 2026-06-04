# Kiosk-Kasse

Einfache, **offline-fähige** Kassen-App (PWA) für einen Kiosk – mit Plus/Minus-Eingabe,
Lagerbestand, Nachbestell-Liste, benennbaren Rechnungen (Deckel/Tab) und Export als
**Excel, PDF und CSV**. Läuft komplett lokal im Gerät (IndexedDB), kein Server nötig.

## 📱 App öffnen / installieren

**→ https://fynnkanters-ops.github.io/kiosk-kasse/**

- Am Handy öffnen und „Zum Startbildschirm hinzufügen" (Android: „App installieren").
- Danach läuft die App **offline**, alle Daten bleiben im Gerät.
- Details: siehe [HANDY-INSTALLATION.txt](HANDY-INSTALLATION.txt)

## Funktionen

- **Kasse:** große +/- Kacheln pro Produkt, laufende Summe, „Bezahlen" oder „Auf Rechnung".
- **Rechnungen:** Verkauf auf einen benannten Deckel buchen, später „Bezahlt".
- **Nachbestellen:** aktualisiert sich automatisch bei Bestand ≤ Mindestbestand.
- **Produkte:** Name, Preis, Bestand, Mindestbestand jederzeit änderbar.
- **Export/Import:** Excel (.xlsx mit Formeln), PDF-Bericht, CSV; Import aus vorhandener Liste.
- **Offline:** Service Worker + App-Manifest, Speicherung in IndexedDB.

## Technik

Reines HTML/CSS/JavaScript, keine Build-Tools. Bibliotheken (lokal eingebunden):
SheetJS (Excel), jsPDF + autotable (PDF).

## Lokal am PC testen

`index.html` doppelklicken, oder `Kiosk starten.bat` für einen lokalen Server.
