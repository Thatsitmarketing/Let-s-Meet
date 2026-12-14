/**
 * Eingehende Nachricht von der Bridge auf der NAS (Firmenhandy als verknüpftes Gerät).
 * POST JSON mit Authorization: Bearer WHATSAPP_BRIDGE_SCHLUESSEL:
 *   { id, von, art: 'text' | 'audio' | 'sonstiges', text?, audio?: base64, typ?: string }
 *   oder vom Team am Handy geschrieben: { id, ich: true, an, text }
 * Nummern ohne Plus (491701234567). Die Bridge bekommt sofort 200, der Bot antwortet im Hintergrund
 * (die Antwort holt die Bridge dann über /api/whatsapp/bridge/ausgang ab).
 *
 * Über die Firmennummer laufen auch normale Kundenchats. Der Bot ignoriert Nummern, die er nicht
 * kennt (eingangVerarbeiten), und Sprachnachrichten werden nur für bekannte Gespräche umgewandelt.
 */
import type { APIRoute } from 'astro';
import { json, trimmen } from '../../../../lib/eingabe';
import { eins } from '../../../../lib/db';
import { eingangVerarbeiten, teamNachricht, type Eingang } from '../../../../lib/whatsapp/bot';
import { bridgeBerechtigt, bridgeKnopf, bridgeModus } from '../../../../lib/whatsapp/bridge';
import { sprachnachrichtZuText } from '../../../../lib/whatsapp/ki';
import { MAX_AUDIO_BYTES } from '../../../../lib/whatsapp/schutz';

const MAX_GESPEICHERT = 4000;
const nummer = (wert: unknown) => trimmen(wert, 40).replace(/\D/g, '');

function base64ZuBytes(b64: string): ArrayBuffer | null {
  try {
    const roh = atob(b64);
    const bytes = new Uint8Array(roh.length);
    for (let i = 0; i < roh.length; i++) bytes[i] = roh.charCodeAt(i);
    return bytes.buffer;
  } catch {
    return null;
  }
}

async function eingangLesen(von: string, id: string, d: Record<string, unknown>): Promise<Eingang> {
  const art = trimmen(d.art, 20);
  if (art === 'text') {
    const text = trimmen(d.text, MAX_GESPEICHERT);
    // "2" oder der Titel einer Antwortmöglichkeit zählt als Knopf (normales WhatsApp hat keine Knöpfe)
    const knopf = await bridgeKnopf(von, text);
    if (knopf) return { waId: id, art: 'knopf', text: knopf.titel, knopf: knopf.id };
    return { waId: id, art: 'text', text, knopf: null };
  }
  if (art === 'audio') {
    // Nur für Leads, die der Bot kennt: normale Kundenchats werden nicht umgewandelt
    const bekannt = await eins('SELECT id FROM wa_gespraeche WHERE telefon = ?', von);
    const roh = typeof d.audio === 'string' && d.audio.length <= Math.ceil((MAX_AUDIO_BYTES * 4) / 3) + 4 ? d.audio : '';
    const daten = bekannt && roh ? base64ZuBytes(roh) : null;
    const text = daten ? (await sprachnachrichtZuText(daten))?.slice(0, MAX_GESPEICHERT) : null;
    return { waId: id, art: 'sprache', text: text ? `(Sprachnachricht) ${text}` : '(Sprachnachricht, nicht verständlich)', knopf: null };
  }
  return { waId: id, art: 'sonstiges', text: `(${trimmen(d.typ, 30) || 'sonstiges'})`, knopf: null };
}

export const POST: APIRoute = async ({ request, locals }) => {
  if (!bridgeBerechtigt(request)) return json(401, { fehler: 'Nicht berechtigt' });
  if (!bridgeModus()) return json(200, { ok: true, ignoriert: 'WHATSAPP_TRANSPORT ist nicht bridge' });
  let d: Record<string, unknown>;
  try {
    d = (await request.json()) as Record<string, unknown>;
  } catch {
    return json(400, { fehler: 'Ungültige Anfrage' });
  }
  const id = trimmen(d.id, 200);
  if (!id) return json(422, { fehler: 'id fehlt' });

  // Vom Team am Firmenhandy geschrieben: der Bot hält sich in diesem Chat raus
  if (d.ich === true) {
    const an = nummer(d.an);
    if (an) locals.cfContext.waitUntil(teamNachricht(an, id, trimmen(d.text, MAX_GESPEICHERT) || '(Nachricht)').catch((f) => console.error('Bridge Team', f)));
    return json(200, { ok: true });
  }

  const von = nummer(d.von);
  if (!/^\d{6,15}$/.test(von)) return json(422, { fehler: 'von ungültig' });
  locals.cfContext.waitUntil(
    (async () => {
      await eingangVerarbeiten(von, await eingangLesen(von, id, d));
    })().catch((f) => console.error('Bridge Eingang', f)),
  );
  return json(200, { ok: true });
};
