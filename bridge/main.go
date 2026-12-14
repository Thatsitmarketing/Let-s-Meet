// WhatsApp Bridge für Let's Meet (seit 2026-12-14).
//
// Läuft als Container auf der Synology NAS im Büro und hängt das Firmenhandy als verknüpftes Gerät
// an (wie WhatsApp Web, Bibliothek whatsmeow). Die Bridge hat keinen offenen Port nach außen:
//
//   - eingehende Einzelchats meldet sie an Let's Meet (POST /api/whatsapp/bridge/eingang)
//   - ausgehende Nachrichten holt sie alle paar Sekunden ab (GET /api/whatsapp/bridge/ausgang),
//     sendet sie mit kurzer Tipp Pause wie ein Mensch und quittiert (POST /api/whatsapp/bridge/quittung)
//
// Gruppen, Status und Kanäle werden nie weitergegeben. Ob ein Chat zum Bot gehört, entscheidet
// Let's Meet: unbekannte Nummern ignoriert der Bot dort, gespeichert wird nichts.
//
// Auf der NAS zeigt http://<nas>:8099 den Verbindungsstatus und beim ersten Start den QR Code
// zum Koppeln (WhatsApp Business am Firmenhandy, Verknüpfte Geräte). Anleitung: LIESMICH.md.
package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/mdp/qrterminal/v3"
	"github.com/skip2/go-qrcode"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
	_ "modernc.org/sqlite"
)

const version = "1.0.0"

// Sprachnachrichten bis 6 MB (gleiche Grenze wie MAX_AUDIO_BYTES in Let's Meet)
const maxAudio = 6 * 1024 * 1024

type konfig struct {
	letsMeet   string
	schluessel string
	daten      string
	http       string
	abruf      time.Duration
	maxProTag  int
	maxAlter   time.Duration
}

func konfigLesen() konfig {
	k := konfig{
		letsMeet:   strings.TrimRight(umgebung("LETSMEET_URL", "https://letsmeet.thatsit.marketing"), "/"),
		schluessel: strings.TrimSpace(os.Getenv("BRIDGE_SCHLUESSEL")),
		daten:      umgebung("DATEN_ORDNER", "/daten"),
		http:       umgebung("HTTP_ADRESSE", ":8099"),
		abruf:      time.Duration(zahl("ABRUF_SEKUNDEN", 5)) * time.Second,
		maxProTag:  zahl("MAX_NACHRICHTEN_PRO_TAG", 150),
		maxAlter:   time.Duration(zahl("MAX_ALTER_STUNDEN", 12)) * time.Hour,
	}
	if len(k.schluessel) < 32 {
		log.Fatal("BRIDGE_SCHLUESSEL fehlt oder ist kürzer als 32 Zeichen (gleicher Wert wie WHATSAPP_BRIDGE_SCHLUESSEL in Let's Meet)")
	}
	return k
}

func umgebung(name, standard string) string {
	if w := strings.TrimSpace(os.Getenv(name)); w != "" {
		return w
	}
	return standard
}

func zahl(name string, standard int) int {
	if n, err := strconv.Atoi(strings.TrimSpace(os.Getenv(name))); err == nil && n > 0 {
		return n
	}
	return standard
}

// zustand ist das, was die Statusseite zeigt.
type zustand struct {
	mu        sync.Mutex
	qr        string
	verbunden bool
	nummer    string
	letzter   string
	gesendet  []time.Time
}

func (z *zustand) setzen(f func(*zustand)) {
	z.mu.Lock()
	defer z.mu.Unlock()
	f(z)
}

// gelesen merkt sich, aus welchem Chat eine eingegangene Nachricht kam (für die Lesebestätigung).
type eingangInfo struct {
	chat   types.JID
	sender types.JID
	zeit   time.Time
}

type bridge struct {
	k      konfig
	cli    *whatsmeow.Client
	z      *zustand
	http   *http.Client
	mu     sync.Mutex
	eigene map[string]time.Time
	ein    map[string]eingangInfo
}

func main() {
	k := konfigLesen()
	if err := os.MkdirAll(k.daten, 0o700); err != nil {
		log.Fatalf("Datenordner %s: %v", k.daten, err)
	}
	ctx, stopp := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopp()

	store.SetOSInfo("Lets Meet Bridge", [3]uint32{1, 0, 0})
	store.DeviceProps.RequireFullSync = proto.Bool(false)

	dbLog := waLog.Stdout("Datenbank", "WARN", true)
	adresse := fmt.Sprintf("file:%s/whatsapp.db?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)", k.daten)
	container, err := sqlstore.New(ctx, "sqlite", adresse, dbLog)
	if err != nil {
		log.Fatalf("Sitzungsspeicher: %v", err)
	}
	geraet, err := container.GetFirstDevice(ctx)
	if err != nil {
		log.Fatalf("Gerät laden: %v", err)
	}

	b := &bridge{
		k:      k,
		cli:    whatsmeow.NewClient(geraet, waLog.Stdout("WhatsApp", "INFO", true)),
		z:      &zustand{},
		http:   &http.Client{Timeout: 20 * time.Second},
		eigene: map[string]time.Time{},
		ein:    map[string]eingangInfo{},
	}
	b.cli.AddEventHandler(b.ereignis)

	go b.statusSeite()

	if b.cli.Store.ID == nil {
		qr, err := b.cli.GetQRChannel(ctx)
		if err != nil {
			log.Fatalf("QR Code: %v", err)
		}
		if err := b.cli.Connect(); err != nil {
			log.Fatalf("Verbinden: %v", err)
		}
		go b.koppeln(qr)
	} else if err := b.cli.Connect(); err != nil {
		log.Fatalf("Verbinden: %v", err)
	}

	go b.ausgangSchleife(ctx)
	go b.aufraeumen(ctx)

	<-ctx.Done()
	log.Println("Bridge wird beendet")
	b.cli.Disconnect()
}

// koppeln zeigt den QR Code im Protokoll und auf der Statusseite, bis das Handy gescannt hat.
func (b *bridge) koppeln(qr <-chan whatsmeow.QRChannelItem) {
	for evt := range qr {
		switch evt.Event {
		case "code":
			b.z.setzen(func(z *zustand) { z.qr = evt.Code })
			log.Println("QR Code zum Koppeln: WhatsApp Business am Firmenhandy, Einstellungen, Verknüpfte Geräte, Gerät hinzufügen. Oder http://<nas>:8099 im Browser öffnen.")
			qrterminal.GenerateHalfBlock(evt.Code, qrterminal.L, os.Stdout)
		case "success":
			b.z.setzen(func(z *zustand) { z.qr = "" })
			log.Println("Gekoppelt")
		case "timeout":
			b.z.setzen(func(z *zustand) { z.qr = "" })
			log.Println("QR Code abgelaufen. Container neu starten, dann kommt ein neuer.")
			os.Exit(1)
		default:
			log.Printf("Koppeln: %s", evt.Event)
		}
	}
}

func (b *bridge) ereignis(e interface{}) {
	switch v := e.(type) {
	case *events.Connected:
		nummer := ""
		if b.cli.Store.ID != nil {
			nummer = b.cli.Store.ID.User
		}
		b.z.setzen(func(z *zustand) { z.verbunden, z.nummer, z.qr = true, nummer, "" })
		log.Printf("Verbunden als +%s", nummer)
	case *events.Disconnected:
		b.z.setzen(func(z *zustand) { z.verbunden = false })
		log.Println("Verbindung getrennt, whatsmeow verbindet neu")
	case *events.LoggedOut:
		b.z.setzen(func(z *zustand) { z.verbunden = false })
		log.Printf("Vom Handy abgemeldet (%v). Container startet neu und zeigt einen neuen QR Code.", v.Reason)
		os.Exit(1)
	case *events.StreamReplaced:
		log.Println("Eine zweite Bridge mit derselben Sitzung läuft. Diese hier wird beendet.")
		os.Exit(1)
	case *events.Message:
		go b.nachricht(v)
	}
}

// telefon macht aus einer JID (Nummer oder verborgene LID) die Telefonnummer ohne Plus.
func (b *bridge) telefon(ctx context.Context, jid, alt types.JID) string {
	if jid.Server == types.DefaultUserServer {
		return jid.User
	}
	if alt.Server == types.DefaultUserServer {
		return alt.User
	}
	if jid.Server == types.HiddenUserServer {
		if pn, err := b.cli.Store.LIDs.GetPNForLID(ctx, jid); err == nil && !pn.IsEmpty() {
			return pn.User
		}
	}
	return ""
}

func (b *bridge) nachricht(evt *events.Message) {
	ctx, abbruch := context.WithTimeout(context.Background(), 60*time.Second)
	defer abbruch()
	info := evt.Info
	// Nur Einzelchats, keine Gruppen, Status oder Kanäle
	if info.IsGroup || (info.Chat.Server != types.DefaultUserServer && info.Chat.Server != types.HiddenUserServer) {
		return
	}
	if time.Since(info.Timestamp) > b.k.maxAlter {
		log.Printf("Alte Nachricht %s übersprungen (%s)", info.ID, info.Timestamp.Format(time.RFC3339))
		return
	}
	text, art, typ := inhalt(evt.Message)

	if info.IsFromMe {
		// Was die Bridge selbst gesendet hat, kennt Let's Meet schon
		b.mu.Lock()
		_, eigen := b.eigene[info.ID]
		b.mu.Unlock()
		if eigen {
			return
		}
		an := b.telefon(ctx, info.Chat, info.RecipientAlt)
		if an == "" {
			return
		}
		if text == "" {
			text = "(" + typ + ")"
		}
		b.senden(ctx, "/api/whatsapp/bridge/eingang", map[string]any{"id": info.ID, "ich": true, "an": an, "text": text}, nil)
		return
	}

	von := b.telefon(ctx, info.Chat, info.SenderAlt)
	if von == "" {
		von = b.telefon(ctx, info.Sender, info.SenderAlt)
	}
	if von == "" {
		log.Printf("Absender von %s nicht auflösbar (%s), übersprungen", info.ID, info.Chat)
		return
	}
	b.mu.Lock()
	b.ein[info.ID] = eingangInfo{chat: info.Chat, sender: info.Sender, zeit: time.Now()}
	b.mu.Unlock()

	daten := map[string]any{"id": info.ID, "von": von, "art": art, "text": text, "typ": typ}
	if art == "audio" {
		a := evt.Message.GetAudioMessage()
		if a.GetFileLength() <= maxAudio {
			if roh, err := b.cli.Download(ctx, a); err == nil && len(roh) <= maxAudio {
				daten["audio"] = base64.StdEncoding.EncodeToString(roh)
			} else if err != nil {
				log.Printf("Sprachnachricht %s nicht geladen: %v", info.ID, err)
			}
		}
	}
	b.senden(ctx, "/api/whatsapp/bridge/eingang", daten, nil)
}

// inhalt liefert Text, Art (text, audio, sonstiges) und einen lesbaren Typ.
func inhalt(m *waE2E.Message) (string, string, string) {
	if m == nil {
		return "", "sonstiges", "leer"
	}
	switch {
	case m.GetConversation() != "":
		return m.GetConversation(), "text", "text"
	case m.GetExtendedTextMessage().GetText() != "":
		return m.GetExtendedTextMessage().GetText(), "text", "text"
	case m.GetAudioMessage() != nil:
		return "", "audio", "Sprachnachricht"
	case m.GetImageMessage() != nil:
		if c := m.GetImageMessage().GetCaption(); c != "" {
			return "(Bild) " + c, "text", "Bild"
		}
		return "", "sonstiges", "Bild"
	case m.GetVideoMessage() != nil:
		if c := m.GetVideoMessage().GetCaption(); c != "" {
			return "(Video) " + c, "text", "Video"
		}
		return "", "sonstiges", "Video"
	case m.GetDocumentMessage() != nil:
		return "", "sonstiges", "Dokument"
	case m.GetStickerMessage() != nil:
		return "", "sonstiges", "Sticker"
	case m.GetLocationMessage() != nil:
		return "", "sonstiges", "Standort"
	case m.GetContactMessage() != nil:
		return "", "sonstiges", "Kontakt"
	case m.GetReactionMessage() != nil:
		return "", "sonstiges", "Reaktion"
	}
	return "", "sonstiges", "Nachricht"
}

type ausgangZeile struct {
	ID    string `json:"id"`
	An    string `json:"an"`
	Art   string `json:"art"`
	Text  string `json:"text"`
	Bezug string `json:"bezug"`
}

func (b *bridge) ausgangSchleife(ctx context.Context) {
	takt := time.NewTicker(b.k.abruf)
	defer takt.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-takt.C:
			b.ausgangAbholen(ctx)
		}
	}
}

func (b *bridge) ausgangAbholen(ctx context.Context) {
	b.z.mu.Lock()
	verbunden, nummer := b.z.verbunden && b.cli.IsLoggedIn(), b.z.nummer
	b.z.mu.Unlock()
	pfad := fmt.Sprintf("/api/whatsapp/bridge/ausgang?verbunden=%s&nummer=%s&version=%s", map[bool]string{true: "1", false: "0"}[verbunden], nummer, version)
	var antwort struct {
		Nachrichten []ausgangZeile `json:"nachrichten"`
	}
	if !b.senden(ctx, pfad, nil, &antwort) || !verbunden {
		return
	}
	for _, n := range antwort.Nachrichten {
		var waID string
		var err error
		switch n.Art {
		case "gelesen":
			err = b.gelesen(ctx, n.Bezug)
		case "text":
			waID, err = b.text(ctx, n.An, n.Text)
		default:
			err = fmt.Errorf("unbekannte Art %q", n.Art)
		}
		q := map[string]any{"id": n.ID, "ok": err == nil}
		if err != nil {
			q["fehler"] = err.Error()
			log.Printf("Nachricht %s an +%s fehlgeschlagen: %v", n.ID, n.An, err)
		} else {
			q["wa_id"] = waID
		}
		b.senden(ctx, "/api/whatsapp/bridge/quittung", q, nil)
	}
}

func (b *bridge) gelesen(ctx context.Context, bezug string) error {
	b.mu.Lock()
	info, ok := b.ein[bezug]
	b.mu.Unlock()
	if !ok {
		return nil // Bridge wurde inzwischen neu gestartet, egal
	}
	if err := b.cli.MarkRead(ctx, []types.MessageID{bezug}, time.Now(), info.chat, info.sender); err != nil {
		return nil // Lesebestätigung ist Kür, kein Fehler fürs Team
	}
	_ = b.cli.SendChatPresence(ctx, info.chat, types.ChatPresenceComposing, types.ChatPresenceMediaText)
	return nil
}

// text sendet wie ein Mensch: erst "schreibt ...", Pause je nach Länge, dann die Nachricht.
func (b *bridge) text(ctx context.Context, an, text string) (string, error) {
	if strings.TrimSpace(text) == "" {
		return "", errors.New("leere Nachricht")
	}
	if !b.tageslimitFrei() {
		return "", fmt.Errorf("Tageslimit von %d Nachrichten erreicht (Schutz der Firmennummer)", b.k.maxProTag)
	}
	treffer, err := b.cli.IsOnWhatsApp(ctx, []string{"+" + an})
	if err != nil {
		return "", fmt.Errorf("WhatsApp Prüfung der Nummer: %w", err)
	}
	if len(treffer) == 0 || !treffer[0].IsIn {
		return "", fmt.Errorf("die Nummer +%s ist nicht bei WhatsApp", an)
	}
	ziel := treffer[0].JID
	_ = b.cli.SendChatPresence(ctx, ziel, types.ChatPresenceComposing, types.ChatPresenceMediaText)
	pause := 1500*time.Millisecond + time.Duration(len([]rune(text)))*35*time.Millisecond
	if pause > 8*time.Second {
		pause = 8 * time.Second
	}
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-time.After(pause):
	}
	antwort, err := b.cli.SendMessage(ctx, ziel, &waE2E.Message{Conversation: proto.String(text)})
	_ = b.cli.SendChatPresence(ctx, ziel, types.ChatPresencePaused, types.ChatPresenceMediaText)
	if err != nil {
		return "", fmt.Errorf("Senden: %w", err)
	}
	b.mu.Lock()
	b.eigene[antwort.ID] = time.Now()
	b.mu.Unlock()
	b.z.setzen(func(z *zustand) {
		z.gesendet = append(z.gesendet, time.Now())
		z.letzter = time.Now().Format("02.01. 15:04")
	})
	// Etwas Abstand zwischen zwei Nachrichten
	time.Sleep(2 * time.Second)
	return antwort.ID, nil
}

func (b *bridge) tageslimitFrei() bool {
	b.z.mu.Lock()
	defer b.z.mu.Unlock()
	grenze := time.Now().Add(-24 * time.Hour)
	rest := b.z.gesendet[:0]
	for _, t := range b.z.gesendet {
		if t.After(grenze) {
			rest = append(rest, t)
		}
	}
	b.z.gesendet = rest
	return len(rest) < b.k.maxProTag
}

// senden ruft Let's Meet auf (POST mit JSON, ohne Körper GET), drei Versuche.
func (b *bridge) senden(ctx context.Context, pfad string, koerper any, ziel any) bool {
	var roh []byte
	if koerper != nil {
		roh, _ = json.Marshal(koerper)
	}
	for versuch := 1; versuch <= 3; versuch++ {
		methode := http.MethodGet
		var leser io.Reader
		if koerper != nil {
			methode, leser = http.MethodPost, bytes.NewReader(roh)
		}
		req, err := http.NewRequestWithContext(ctx, methode, b.k.letsMeet+pfad, leser)
		if err != nil {
			log.Printf("Anfrage %s: %v", pfad, err)
			return false
		}
		req.Header.Set("Authorization", "Bearer "+b.k.schluessel)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "lets-meet-bridge/"+version)
		res, err := b.http.Do(req)
		if err == nil {
			antwort, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
			res.Body.Close()
			if res.StatusCode < 300 {
				if ziel != nil {
					_ = json.Unmarshal(antwort, ziel)
				}
				return true
			}
			if res.StatusCode == http.StatusUnauthorized {
				log.Printf("Let's Meet lehnt den Schlüssel ab (401). BRIDGE_SCHLUESSEL und WHATSAPP_BRIDGE_SCHLUESSEL vergleichen.")
				return false
			}
			err = fmt.Errorf("Status %d: %s", res.StatusCode, strings.TrimSpace(string(antwort)))
		}
		log.Printf("Let's Meet %s, Versuch %d: %v", strings.SplitN(pfad, "?", 2)[0], versuch, err)
		select {
		case <-ctx.Done():
			return false
		case <-time.After(time.Duration(versuch*2) * time.Second):
		}
	}
	return false
}

func (b *bridge) aufraeumen(ctx context.Context) {
	takt := time.NewTicker(30 * time.Minute)
	defer takt.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-takt.C:
			grenze := time.Now().Add(-24 * time.Hour)
			b.mu.Lock()
			for id, t := range b.eigene {
				if t.Before(grenze) {
					delete(b.eigene, id)
				}
			}
			for id, e := range b.ein {
				if e.zeit.Before(grenze) {
					delete(b.ein, id)
				}
			}
			b.mu.Unlock()
		}
	}
}

// statusSeite: nur im Büronetz erreichbar (Port nicht im Router freigeben).
func (b *bridge) statusSeite() {
	mux := http.NewServeMux()
	mux.HandleFunc("/gesund", func(w http.ResponseWriter, _ *http.Request) {
		b.z.mu.Lock()
		ok := b.z.verbunden
		b.z.mu.Unlock()
		if !ok {
			http.Error(w, "nicht verbunden", http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/qr.png", func(w http.ResponseWriter, _ *http.Request) {
		b.z.mu.Lock()
		code := b.z.qr
		b.z.mu.Unlock()
		if code == "" {
			http.NotFound(w, nil)
			return
		}
		png, err := qrcode.Encode(code, qrcode.Medium, 320)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(png)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		b.z.mu.Lock()
		qr, verbunden, nummer, letzter, heute := b.z.qr != "", b.z.verbunden, b.z.nummer, b.z.letzter, len(b.z.gesendet)
		b.z.mu.Unlock()
		inhalt := ""
		switch {
		case qr:
			inhalt = `<h1>Firmenhandy koppeln</h1><p>WhatsApp Business am Firmenhandy öffnen, Einstellungen, Verknüpfte Geräte, Gerät hinzufügen und diesen Code scannen. Der Code wechselt alle 20 Sekunden, die Seite lädt sich selbst neu.</p><img src="/qr.png" width="320" height="320" alt="QR Code">`
		case verbunden:
			inhalt = fmt.Sprintf(`<h1>Verbunden</h1><p>Firmenhandy +%s ist gekoppelt.</p><p>Gesendet in den letzten 24 Stunden: %d (Grenze %d). Zuletzt: %s</p>`, html.EscapeString(nummer), heute, b.k.maxProTag, html.EscapeString(fallback(letzter, "noch nichts")))
		default:
			inhalt = `<h1>Nicht verbunden</h1><p>Die Bridge verbindet sich gerade neu. Bleibt das so, Container neu starten und das Protokoll ansehen.</p>`
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprintf(w, `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Let's Meet Bridge</title>
<style>body{font-family:system-ui,sans-serif;background:#0e0e0e;color:#fff;max-width:40rem;margin:3rem auto;padding:0 1rem}h1{color:#dc9832}img{background:#fff;padding:12px}</style></head>
<body>%s<p style="color:#888">Bridge %s · Let's Meet: %s</p></body></html>`, inhalt, version, html.EscapeString(b.k.letsMeet))
	})
	log.Printf("Statusseite auf %s", b.k.http)
	if err := http.ListenAndServe(b.k.http, mux); err != nil {
		log.Fatalf("Statusseite: %v", err)
	}
}

func fallback(w, f string) string {
	if w == "" {
		return f
	}
	return w
}
