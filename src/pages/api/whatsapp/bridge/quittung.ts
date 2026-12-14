/**
 * Quittung der Bridge für eine ausgegebene Nachricht.
 * POST JSON { id, ok, wa_id?, fehler? } mit Authorization: Bearer WHATSAPP_BRIDGE_SCHLUESSEL.
 * Ein Fehler beim Senden (etwa Nummer nicht bei WhatsApp) geht wie bei der Cloud API ans Team.
 */
import type { APIRoute } from 'astro';
import { json, trimmen } from '../../../../lib/eingabe';
import { bridgeBerechtigt, bridgeQuittieren } from '../../../../lib/whatsapp/bridge';
import { sendefehler } from '../../../../lib/whatsapp/bot';

export const POST: APIRoute = async ({ request, locals }) => {
  if (!bridgeBerechtigt(request)) return json(401, { fehler: 'Nicht berechtigt' });
  let d: Record<string, unknown>;
  try {
    d = (await request.json()) as Record<string, unknown>;
  } catch {
    return json(400, { fehler: 'Ungültige Anfrage' });
  }
  const id = trimmen(d.id, 60);
  if (!id) return json(422, { fehler: 'id fehlt' });
  const ok = d.ok === true;
  const ergebnis = await bridgeQuittieren(id, ok, trimmen(d.wa_id, 200) || null, ok ? null : trimmen(d.fehler, 500));
  if (!ergebnis) return json(404, { fehler: 'Unbekannte Nachricht' });
  if (ergebnis.fehler && ergebnis.art === 'text' && ergebnis.an) {
    locals.cfContext.waitUntil(sendefehler(ergebnis.an, ergebnis.fehler).catch((f) => console.error('Bridge Sendefehler', f)));
  }
  return json(200, { ok: true });
};
