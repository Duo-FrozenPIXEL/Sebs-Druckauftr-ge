# 3D-Druck Service

## Starten (Windows / Mac / Linux)
1. Node.js (Version 18 oder neuer) installieren: https://nodejs.org
2. In diesem Ordner ein Terminal öffnen und ausführen:
   npm install
   ADMIN_USER=chef ADMIN_PASS=DeinPasswort node server.js
   (Windows PowerShell:  $env:ADMIN_USER="chef"; $env:ADMIN_PASS="DeinPasswort"; node server.js)
3. Im Browser öffnen: http://localhost:3000

Das Chef-Konto wird nur beim allerersten Start angelegt. Ohne ADMIN_PASS wird ein
Zufallspasswort im Terminal angezeigt. Danach kannst du es oben rechts unter "Passwort" ändern.

## Kunden
Als Chef: Reiter "Benutzer" -> neuen Benutzer mit Passwort anlegen und die Zugangsdaten weitergeben.

## Von jedem Computer aus erreichbar machen
Der Server muss dauerhaft laufen und aus dem Internet erreichbar sein, z. B. auf einem kleinen
Server/VPS oder Raspberry Pi hinter einer HTTPS-Adresse (Reverse Proxy wie Caddy oder nginx).
Dann zusätzlich starten mit:  COOKIE_SECURE=1 TRUST_PROXY=1 node server.js
WICHTIG: Ohne HTTPS würden Passwörter unverschlüsselt übertragen.

## Anpassen
- config.js: Materialien, Orte (Germering), Bauraum und Schätzwerte (Füllung, Geschwindigkeit, +20 % Filament)
- Daten liegen in data/ (db.json + uploads/) – diesen Ordner sichern.

## Hinweis zur Dauer
Die Dauer ist eine Schätzung aus Volumen, Oberfläche, Höhe und Überhängen (Stützen) mit typischen
Werten für den Prusa Core One+ (Gen2). Sie ersetzt keinen echten Slicer (PrusaSlicer).

## Demo auf GitHub Pages
Die Webseite liegt in public/index.html (CSS und JavaScript sind direkt darin eingebettet).
GitHub Pages veröffentlicht den Hauptordner von main; die index.html dort leitet automatisch nach public/ weiter:
https://duo-frozenpixel.github.io/Sebs-Druckauftr-ge/
(Einstellung: Settings → Pages → Source "Deploy from a branch", Branch main, Ordner / (root).)

GitHub Pages kann keinen Node-Server ausführen. Dort läuft die Seite deshalb automatisch im
Demo-Modus mit Beispieldaten (nichts wird gespeichert):
- Anmelden als **chef** → Chef-Ansicht (alle Bestellungen, Benutzerverwaltung)
- Anmelden als **anna**, **max** oder einem anderen Namen → Kunden-Ansicht (eigene Bestellungen, Bestell-Assistent)
- Passwort beliebig

Den Demo-Modus kann man auch lokal testen: http://localhost:3000/?demo
