# WhatsApp Bridge auf der Synology NAS

**Backup Weg, seit 2026-12-14.** Standard bleibt die Cloud API von Meta mit Coexistence (`WHATSAPP_TRANSPORT = "cloud"`). Mit `"bridge"` läuft der WhatsApp Setting Bot stattdessen über das **Firmenhandy als verknüpftes Gerät** (wie WhatsApp Web). Diese Bridge hält die Verbindung auf der NAS im Büro. Das Gehirn bleibt der Bot in Let's Meet (`src/lib/whatsapp/`).

```
Firmenhandy ─ verknüpftes Gerät ─ Bridge (NAS, Docker) ──HTTPS──> Let's Meet (Cloudflare)
                                       holt Nachrichten ab, meldet Eingänge
```

* Kein offener Port nach außen: die Bridge fragt Let's Meet alle 5 Sekunden nach neuen Nachrichten und meldet Eingänge selbst.
* Nur Einzelchats gehen an Let's Meet, keine Gruppen, kein Status. Nummern, die der Bot nicht kennt, ignoriert Let's Meet und speichert nichts.
* Vor jeder Nachricht zeigt die Bridge „schreibt …“ und wartet je nach Länge 1,5 bis 8 Sekunden, dazwischen 2 Sekunden Abstand. Höchstens 150 Nachrichten in 24 Stunden.
* Knöpfe gibt es in normalem WhatsApp nicht. Die Antwortmöglichkeiten stehen nummeriert im Text, die Antwort „2“ oder der Text selbst zählt als Knopf.
* Das Firmenhandy muss nicht dauernd an sein, aber **mindestens alle 14 Tage einmal online**, sonst meldet WhatsApp das verknüpfte Gerät ab.
* Die NAS muss laufen. Bleibt eine Nachricht 15 Minuten liegen, meldet Let's Meet den Lead wie bisher ans Team zum Anrufen.

**Risiko:** inoffizieller Weg, verstößt gegen die Nutzungsbedingungen von WhatsApp. Gering bei rund 10 Chats pro Woche, mit Einwilligung im Formular und menschlichem Tempo, aber nicht null. Wird die Firmennummer gesperrt, ist der Kanal weg.

## Einrichtung (einmalig, rund 20 Minuten)

### 1. Schlüssel erzeugen und in Let's Meet setzen

Einen zufälligen Schlüssel mit mindestens 32 Zeichen erzeugen, zum Beispiel im Passwortmanager (nur Buchstaben und Zahlen).

Cloudflare Dashboard, Workers & Pages, Worker **let-s-meet**, Einstellungen, Variablen und Geheimnisse: Secret `WHATSAPP_BRIDGE_SCHLUESSEL` mit diesem Wert anlegen. In `wrangler.jsonc` `WHATSAPP_TRANSPORT` von `cloud` auf `bridge` stellen und deployen (erst nach Schritt 4, sonst bleiben Nachrichten liegen, bis das Handy gekoppelt ist). Auf der Landingpage `WHATSAPP_WEG` auf `'bridge'` stellen, damit die Datenschutzerklärung passt.

Danach die Migration `0019_whatsapp_bridge.sql` auf der D1 einspielen (Regel in der CLAUDE.md, Abschnitt Migrationen).

### 2. Ordner auf die NAS legen

1. Auf GitHub im Repo `Thatsitmarketing/Let-s-Meet` den Ordner `bridge` herunterladen (oder das Repo als ZIP und nur `bridge` entpacken).
2. In DSM, File Station, unter `docker` einen Ordner `whatsapp-bridge` anlegen und den Inhalt von `bridge` hineinkopieren (`Dockerfile`, `docker-compose.yml`, `go.mod`, `go.sum`, `main.go`, `bridge.env.beispiel`).
3. `bridge.env.beispiel` kopieren, Kopie `bridge.env` nennen und `BRIDGE_SCHLUESSEL` mit dem Schlüssel aus Schritt 1 füllen.
4. Unterordner `daten` anlegen (dort liegt später die Sitzung des Firmenhandys).

### 3. Container bauen und starten

DSM, **Container Manager**, Projekt, Erstellen:

* Projektname `whatsapp-bridge`
* Pfad: der Ordner `docker/whatsapp-bridge`
* Quelle: „Vorhandene docker-compose.yml verwenden“
* Weiter, Fertig. Der Container Manager baut das Image (dauert beim ersten Mal ein paar Minuten, die NAS braucht dafür Internet) und startet es.

Fehlt der Container Manager, in DSM unter Paket-Zentrum installieren (DSM 7.2 oder neuer).

### 4. Firmenhandy koppeln

1. Im Büronetz im Browser `http://ti-nas:8099` öffnen (oder `http://192.168.0.203:8099`). Dort steht der QR Code.
2. Am Firmenhandy **WhatsApp Business** öffnen, Einstellungen, Verknüpfte Geräte, Gerät hinzufügen, Code scannen.
3. Die Seite zeigt nach ein paar Sekunden „Verbunden“ mit der Firmennummer. Im Handy steht das Gerät als „Lets Meet Bridge“.

Der Code wechselt alle 20 Sekunden. Läuft er ab, beendet sich der Container und startet mit einem neuen Code neu.

### 5. Prüfen

* Let's Meet, Backoffice, **WhatsApp Bot**: oben steht grün „WhatsApp Bridge verbunden mit +49…“. Rot heißt: NAS meldet sich nicht oder Handy nicht verbunden.
* Testlead über die Landingpage mit eigener Nummer und Haken bei WhatsApp. Die erste Nachricht kommt zu Geschäftszeiten.
* Danach auf der Landingpage `WHATSAPP_BOT_AKTIV` wieder auf `true` stellen (Repo `ad_web_entwurf_landingpage`, `src/daten/whatsapp.ts`), damit Leads die Auswahl WhatsApp oder Anruf sehen.

## Betrieb

| Was | Wie |
| --- | --- |
| Status | `http://ti-nas:8099` im Büronetz. Der Container steht im Container Manager auf „Fehlerhaft“ (unhealthy), solange das Handy nicht verbunden ist |
| Protokoll | Container Manager, Container `whatsapp-bridge`, Protokoll |
| Neu koppeln | Im Handy das Gerät entfernen oder im Ordner `daten` die Datei `whatsapp.db*` löschen, Container neu starten, Schritt 4 |
| Aktualisieren | Neue Dateien in den Ordner kopieren, im Container Manager Projekt stoppen, „Bauen“, starten. Die Sitzung im Ordner `daten` bleibt erhalten |
| Bot pausieren | In Let's Meet `WHATSAPP_TRANSPORT` auf `cloud` stellen oder den Container stoppen (dann ruft das Team nach 15 Minuten an) |

**Wichtig:** Der Ordner `daten` ist die Sitzung der Firmennummer. Wer ihn kopiert, kann als Firmennummer schreiben. Nicht freigeben, nicht in ein Backup außerhalb der NAS. Port 8099 im Router nie freigeben.

## Einstellungen (`bridge.env`)

| Name | Standard | Zweck |
| --- | --- | --- |
| `BRIDGE_SCHLUESSEL` | Pflicht | Gleicher Wert wie `WHATSAPP_BRIDGE_SCHLUESSEL` in Let's Meet, mindestens 32 Zeichen |
| `LETSMEET_URL` | `https://letsmeet.thatsit.marketing` | Adresse von Let's Meet |
| `ABRUF_SEKUNDEN` | 5 | Wie oft die Bridge nach Nachrichten fragt |
| `MAX_NACHRICHTEN_PRO_TAG` | 150 | Schutz der Firmennummer, darüber gibt es Sendefehler und das Team ruft an |
| `MAX_ALTER_STUNDEN` | 12 | Ältere Nachrichten (etwa nach langem Ausfall) gehen nicht mehr an den Bot |

## Technik

Go, [whatsmeow](https://github.com/tulir/whatsmeow) (Multi Device Protokoll von WhatsApp Web), SQLite ohne CGO (`modernc.org/sqlite`), Image auf Alpine, rund 42 MB, läuft auf Synology mit Intel und ARM. Gegenstück in Let's Meet: `src/lib/whatsapp/bridge.ts`, Endpunkte unter `src/pages/api/whatsapp/bridge/`, Migration `0019_whatsapp_bridge.sql`.
