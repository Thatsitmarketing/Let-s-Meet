-- WhatsApp Bridge auf der NAS (seit 2026-12-14): statt der Cloud API von Meta laeuft der Bot ueber
-- das Firmenhandy als verknuepftes Geraet. Let's Meet legt jede ausgehende Nachricht hier ab, die
-- Bridge holt sie ab (GET /api/whatsapp/bridge/ausgang), sendet und quittiert. Siehe
-- src/lib/whatsapp/bridge.ts und bridge/LIESMICH.md.

CREATE TABLE IF NOT EXISTS wa_bridge_ausgang (
  id TEXT PRIMARY KEY,
  -- Nummer ohne Plus, wie in wa_gespraeche.telefon
  an TEXT NOT NULL,
  -- text oder gelesen (Lesebestaetigung und "schreibt ...")
  art TEXT NOT NULL,
  text TEXT,
  -- JSON [{id, titel}]: Antwortmoeglichkeiten, die als 1, 2, 3 im Text stehen
  knoepfe TEXT,
  -- bei art gelesen: ID der eingegangenen Nachricht
  bezug TEXT,
  erstellt_am TEXT NOT NULL,
  abgeholt_am TEXT,
  versuche INTEGER NOT NULL DEFAULT 0,
  gesendet_am TEXT,
  wa_id TEXT,
  fehler TEXT
);
CREATE INDEX IF NOT EXISTS wa_bridge_ausgang_offen ON wa_bridge_ausgang (gesendet_am, fehler, erstellt_am);
CREATE INDEX IF NOT EXISTS wa_bridge_ausgang_an ON wa_bridge_ausgang (an, erstellt_am);

-- Letztes Lebenszeichen der Bridge (eine Zeile, id = 'nas')
CREATE TABLE IF NOT EXISTS wa_bridge_status (
  id TEXT PRIMARY KEY,
  verbunden INTEGER NOT NULL DEFAULT 0,
  nummer TEXT,
  version TEXT,
  zuletzt_am TEXT NOT NULL,
  gewarnt_am TEXT
);
