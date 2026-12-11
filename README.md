# 3D-Druck Service

Kunden laden STL/OBJ-Dateien hoch und wählen Material, Abholort und Termin. Der Chef verwaltet alles in einem
Admin-Bereich. Die Website läuft auf **GitHub Pages**. Daten, Logins, Dateien und das Protokoll liegen bei **Supabase**,
deshalb sehen alle Besucher denselben, aktuellen Stand.

**Live:** https://duo-frozenpixel.github.io/Sebs-Druckauftr-ge/

## Was kann der Chef?
| Bereich | Funktionen |
|---|---|
| **Übersicht** | Kennzahlen (neu, angenommen, im Druck, abholbereit, überfällig, offenes Filament und offene Druckzeit), Termine der nächsten 14 Tage, letzte Aktivitäten |
| **Aufträge** | Suche und Filter (Status, Kunde, Material, Ort, Zeitraum), Status direkt ändern, Termin/Ort/Notiz an den Kunden bearbeiten, 3D-Vorschau, Schätzung von Dauer und Filament, Datei-Download, Löschen, CSV-Export |
| **Benutzer** | Anlegen (mit Passwort-Generator), Rolle Kunde/Chef, Sperren und Entsperren, überall abmelden, Passwort setzen, Löschen |
| **Protokoll** | Jede Aktion mit Zeit, Person, Ziel und Details. Filterbar, CSV-Export. **Kann von niemandem geändert oder gelöscht werden.** |
| **Einstellungen** | Materialien (Dichte, Durchsatz) und Abholorte hinzufügen und (de)aktivieren |

Kunden sehen nur ihre eigenen Bestellungen mit Status und Hinweis vom Chef und können neue Bestellungen noch stornieren.
Änderungen erscheinen bei allen sofort (Live-Aktualisierung).

## Einrichtung (einmalig, ca. 15 Minuten)

### 1. Supabase-Projekt anlegen
Auf https://supabase.com kostenlos registrieren → **New project**, Region am besten *Frankfurt (eu-central-1)*.

### 2. Registrierung abschalten (wichtig!)
*Authentication → Sign In / Providers → Email*: **„Allow new users to sign up“ ausschalten.**
Konten legt nur der Chef an. Zusätzlich unter *Authentication → Policies* (bzw. Passwort-Einstellungen) die
Mindestlänge auf **10** stellen.

### 3. Datenbank einrichten
*SQL Editor → New query* → den kompletten Inhalt von [`supabase/setup.sql`](supabase/setup.sql) einfügen → **Run**.
Das Skript kann später gefahrlos erneut ausgeführt werden.

### 4. Edge Function „admin“ anlegen
*Edge Functions → Deploy a new function → Via Editor*, Name **`admin`**, den Inhalt von
[`supabase/functions/admin/index.ts`](supabase/functions/admin/index.ts) einfügen → **Deploy**.
„Verify JWT“ eingeschaltet lassen.

Optional unter *Edge Functions → Secrets*:
- `ALLOWED_ORIGINS`: erlaubte Webseiten, Standard `https://duo-frozenpixel.github.io,http://localhost:8080`
- `USER_EMAIL_DOMAIN`: Standard `sebs-druck.example.com` (muss zu `CONFIG.USER_EMAIL_DOMAIN` in der Seite passen)

### 5. Ersten Chef anlegen
*Authentication → Users → Add user → Create new user*
- E-Mail: `chef@sebs-druck.example.com` (Benutzername vor dem @, Domain wie oben)
- Passwort: mindestens 10 Zeichen, **„Auto Confirm User“ anhaken**

Danach im *SQL Editor*:
```sql
select public.bootstrap_admin('chef@sebs-druck.example.com', 'chef');
```
Anmelden kann sich der Chef dann einfach mit dem Benutzernamen **chef**. Weitere Benutzer legt er auf der Website an.

### 6. Website verbinden
*Project Settings → API* (bzw. *Data API*): **Project URL** und **anon public key** kopieren und in
`public/index.html` ganz oben im Script bei `CONFIG` eintragen. Das geht auch direkt auf GitHub mit dem Stift-Symbol.
Der anon key darf öffentlich sein: Geschützt wird alles über die Zugriffsregeln in der Datenbank.

Nach dem Speichern auf `main` aktualisiert der Workflow „CSP aktualisieren“ automatisch die Sicherheits-Prüfsummen.
Nach 1–2 Minuten ist die Seite live.

## Sicherheit
- **Row Level Security** auf allen Tabellen. Kunden sehen und ändern nur ihre eigenen Daten, auch wenn jemand die API
  direkt benutzt. Die Regeln sind mit über 50 automatisierten Tests geprüft (Gast, Kunde, Konto ohne Profil, gesperrt,
  abgemeldet, Chef).
- Die Datenbank prüft **jede Bestellung** selbst: Besitzer, Status, Material, Ort, Datum (frühestens in 4 Tagen) und Dateipfad.
- **Dateien** liegen in einem privaten Bucket (max. 60 MB, nur .stl/.obj, nur im eigenen Ordner).
- **Gesperrte** oder vom Chef **abgemeldete** Konten verlieren sofort den Zugriff.
- Benutzerverwaltung läuft nur über die Edge Function mit geheimem Service-Schlüssel. Der Schlüssel kommt nie in den Browser.
- Das **Protokoll** kann nur ergänzt werden. Update, Delete und Truncate blockiert ein Trigger, sogar für den Datenbank-Besitzer.
- Die Schätzung (Dauer/Filament) berechnet der Browser des Chefs aus der echten Datei. Kunden können sie weder sehen noch fälschen.
- **Content Security Policy** mit SHA-256-Hashes: Es läuft nur der eingebettete Code und Bibliotheken von cdn.jsdelivr.net.
  Dazu kommen ein Schutz gegen Einbetten in fremde Seiten (Clickjacking) und CSV-Export mit Schutz gegen Formel-Injection.
- Passwörter: mindestens 10 Zeichen. Fehlgeschlagene Anmeldungen werden protokolliert, Supabase bremst wiederholte Versuche.

## Dateien
| Datei | Zweck |
|---|---|
| `public/index.html` | die komplette Website (HTML, CSS und JavaScript in einer Datei) |
| `index.html` | leitet auf GitHub Pages von `/` nach `public/` weiter |
| `supabase/setup.sql` | Tabellen, Zugriffsregeln, Trigger, Protokoll, Speicher |
| `supabase/functions/admin/index.ts` | Benutzerverwaltung (Edge Function) |
| `tools/csp.mjs` | berechnet die CSP-Prüfsummen (`npm run csp`) |
| `.github/workflows/csp.yml` | führt `tools/csp.mjs` nach jeder Änderung automatisch aus |
| `tests/` | Tests der Zugriffsregeln gegen ein lokales PostgreSQL (`bash tests/run.sh`) |

## Lokal testen
```
npx serve public -l 8080
```
Dann http://localhost:8080 öffnen (die Adresse ist in der Edge Function bereits erlaubt).

## Hinweis zur Dauer
Die Dauer ist eine Schätzung aus Volumen, Oberfläche, Höhe und Überhängen mit typischen Werten für den
Prusa Core One+ (Gen2). Sie ersetzt keinen echten Slicer (PrusaSlicer).
