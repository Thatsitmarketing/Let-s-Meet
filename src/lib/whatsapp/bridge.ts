/**
 * WhatsApp Bridge auf der NAS (seit 2026-12-14). Mit WHATSAPP_TRANSPORT = "bridge" sendet der Bot
 * nicht über die Cloud API von Meta, sondern über das Firmenhandy, das als verknüpftes Gerät an
 * einer kleinen Bridge auf der NAS hängt (Ordner `bridge/` in diesem Repo, whatsmeow).
 *
 * Die Bridge braucht keinen offenen Port: sie holt ausgehende Nachrichten selbst ab
 * (GET /api/whatsapp/bridge/ausgang), sendet sie, quittiert (POST /api/whatsapp/bridge/quittung)
 * und meldet eingehende Nachrichten (POST /api/whatsapp/bridge/eingang). Alle drei mit
 * Authorization: Bearer WHATSAPP_BRIDGE_SCHLUESSEL.
 *
 * Bleibt eine Nachricht 15 Minuten liegen (NAS aus, Handy abgemeldet), meldet der Cron das am
 * Gespräch als Sendefehler: der Lead geht wie bei der Cloud API ans Team zum Anrufen.
 */
import { env } from 'cloudflare:workers';
import { alle, ausfuehren, eins, jetztIso, neueId } from '../db';
import { schluesselGleich } from '../playbooks';
import { knopfAusAntwort, textMitKnoepfen, type BridgeKnopf } from './bridge-knoepfe';

/** Wie lange eine Nachricht höchstens auf die Bridge wartet, bevor das Team informiert wird */
export const BRIDGE_WARTEZEIT_MIN = 15;
/** Ab wann eine abgeholte, aber nicht quittierte Nachricht erneut ausgegeben wird */
const NEU_AUSGEBEN_MIN = 2;
const MAX_VERSUCHE = 3;

export function bridgeModus() {
  return (env.WHATSAPP_TRANSPORT ?? '').trim().toLowerCase() === 'bridge';
}

export function bridgeBerechtigt(request: Request) {
  const geheim = env.WHATSAPP_BRIDGE_SCHLUESSEL?.trim();
  if (!geheim || geheim.length < 32) return false;
  const kopf = request.headers.get('authorization') ?? '';
  const token = kopf.startsWith('Bearer ') ? kopf.slice(7).trim() : '';
  return token.length > 0 && schluesselGleich(token, geheim);
}

/** Legt eine Nachricht für die Bridge ab. Rückgabe "bridge:<id>", bis die Quittung die echte ID setzt. */
export async function bridgeEinreihen(an: string, text: string, knoepfe: BridgeKnopf[] = []) {
  const id = neueId();
  await ausfuehren(
    'INSERT INTO wa_bridge_ausgang (id, an, art, text, knoepfe, erstellt_am) VALUES (?, ?, ?, ?, ?, ?)',
    id, an, 'text', textMitKnoepfen(text, knoepfe).slice(0, 4096), knoepfe.length ? JSON.stringify(knoepfe.slice(0, 3)) : null, jetztIso(),
  );
  return `bridge:${id}`;
}

/** Blaue Haken und "schreibt ..." für eine eingegangene Nachricht. */
export async function bridgeGelesen(messageId: string) {
  if (!messageId) return;
  await ausfuehren(
    'INSERT INTO wa_bridge_ausgang (id, an, art, bezug, erstellt_am) VALUES (?, ?, ?, ?, ?)',
    neueId(), '', 'gelesen', messageId.slice(0, 200), jetztIso(),
  );
}

/**
 * Antwort "2" oder der Titel eines Knopfs: als Druck auf den Knopf der letzten Nachricht mit
 * Knöpfen an diese Nummer werten (höchstens 7 Tage alt).
 */
export async function bridgeKnopf(an: string, text: string): Promise<BridgeKnopf | null> {
  const letzte = await eins<{ knoepfe: string }>(
    "SELECT knoepfe FROM wa_bridge_ausgang WHERE an = ? AND art = 'text' AND erstellt_am > ? ORDER BY erstellt_am DESC LIMIT 1",
    an, new Date(Date.now() - 7 * 86_400_000).toISOString(),
  );
  if (!letzte?.knoepfe) return null;
  try {
    return knopfAusAntwort(text, JSON.parse(letzte.knoepfe) as BridgeKnopf[]);
  } catch {
    return null;
  }
}

export interface AusgangZeile {
  id: string;
  an: string;
  art: 'text' | 'gelesen';
  text: string | null;
  bezug: string | null;
}

/** Gibt offene Nachrichten an die Bridge aus und merkt sich, wann sie abgeholt wurden. */
export async function bridgeAusgeben(grenze = 10): Promise<AusgangZeile[]> {
  const jetzt = jetztIso();
  const neuAb = new Date(Date.now() - NEU_AUSGEBEN_MIN * 60_000).toISOString();
  const zeilen = await alle<AusgangZeile>(
    `SELECT id, an, art, text, bezug FROM wa_bridge_ausgang
      WHERE gesendet_am IS NULL AND fehler IS NULL AND versuche < ? AND (abgeholt_am IS NULL OR abgeholt_am < ?)
      ORDER BY erstellt_am LIMIT ?`,
    MAX_VERSUCHE, neuAb, grenze,
  );
  for (const z of zeilen) {
    await ausfuehren('UPDATE wa_bridge_ausgang SET abgeholt_am = ?, versuche = versuche + 1 WHERE id = ?', jetzt, z.id);
  }
  return zeilen;
}

/** Quittung der Bridge. Bei Erfolg bekommt das Protokoll die echte WhatsApp ID (für das Echo). */
export async function bridgeQuittieren(id: string, ok: boolean, waId: string | null, fehler: string | null) {
  const z = await eins<{ an: string; art: string }>('SELECT an, art FROM wa_bridge_ausgang WHERE id = ?', id);
  if (!z) return null;
  if (ok) {
    await ausfuehren('UPDATE wa_bridge_ausgang SET gesendet_am = ?, wa_id = ? WHERE id = ?', jetztIso(), waId, id);
    if (waId) await ausfuehren('UPDATE OR IGNORE wa_nachrichten SET wa_message_id = ? WHERE wa_message_id = ?', waId, `bridge:${id}`);
    return { an: z.an, art: z.art, fehler: null };
  }
  const text = (fehler || 'Unbekannter Fehler der Bridge').slice(0, 500);
  await ausfuehren('UPDATE wa_bridge_ausgang SET fehler = ? WHERE id = ?', text, id);
  return { an: z.an, art: z.art, fehler: text };
}

/** Lebenszeichen bei jedem Abholen. */
export async function bridgeLebenszeichen(verbunden: boolean, nummer: string, version: string) {
  await ausfuehren(
    `INSERT INTO wa_bridge_status (id, verbunden, nummer, version, zuletzt_am) VALUES ('nas', ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET verbunden = excluded.verbunden, nummer = excluded.nummer, version = excluded.version,
       zuletzt_am = excluded.zuletzt_am, gewarnt_am = CASE WHEN excluded.verbunden = 1 THEN NULL ELSE wa_bridge_status.gewarnt_am END`,
    verbunden ? 1 : 0, nummer.slice(0, 20), version.slice(0, 40), jetztIso(),
  );
}

export interface BridgeStatus {
  verbunden: number;
  nummer: string | null;
  version: string | null;
  zuletzt_am: string;
  gewarnt_am: string | null;
}

export function bridgeStatus() {
  return eins<BridgeStatus>("SELECT verbunden, nummer, version, zuletzt_am, gewarnt_am FROM wa_bridge_status WHERE id = 'nas'");
}

/**
 * Für den Cron: Textnachrichten, die zu lange liegen, als Fehler markieren. Rückgabe die
 * betroffenen Nummern (je Nummer einmal), der Bot meldet sie dann ans Team.
 */
export async function bridgeLiegengeblieben(): Promise<{ an: string; fehler: string }[]> {
  const grenze = new Date(Date.now() - BRIDGE_WARTEZEIT_MIN * 60_000).toISOString();
  const status = await bridgeStatus();
  const grund = !status
    ? 'Die WhatsApp Bridge auf der NAS hat sich noch nie gemeldet.'
    : status.zuletzt_am < grenze
      ? `Die WhatsApp Bridge auf der NAS meldet sich seit ${status.zuletzt_am.slice(0, 16).replace('T', ' ')} UTC nicht mehr (NAS aus oder offline?).`
      : !status.verbunden
        ? 'Die WhatsApp Bridge läuft, ist aber nicht mit dem Firmenhandy verbunden (neu koppeln, siehe bridge/LIESMICH.md).'
        : 'Die WhatsApp Bridge hat die Nachricht nicht gesendet.';
  const liegen = await alle<{ id: string; an: string; art: string }>(
    'SELECT id, an, art FROM wa_bridge_ausgang WHERE gesendet_am IS NULL AND fehler IS NULL AND (erstellt_am < ? OR versuche >= ?) LIMIT 100',
    grenze, MAX_VERSUCHE,
  );
  const nummern = new Map<string, string>();
  for (const z of liegen) {
    await ausfuehren('UPDATE wa_bridge_ausgang SET fehler = ? WHERE id = ?', grund, z.id);
    if (z.art === 'text' && z.an) nummern.set(z.an, grund);
  }
  return [...nummern].map(([an, fehler]) => ({ an, fehler }));
}

/** Gesendete Zeilen nach 30 Tagen löschen (Löschfrist wie die übrigen WhatsApp Daten). */
export async function bridgeAufraeumen() {
  const grenze = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const res = await ausfuehren('DELETE FROM wa_bridge_ausgang WHERE erstellt_am < ?', grenze);
  return res.meta?.changes ?? 0;
}
