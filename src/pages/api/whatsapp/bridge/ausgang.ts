/**
 * Die Bridge auf der NAS holt hier ausgehende Nachrichten ab (alle paar Sekunden).
 * GET ?verbunden=1&nummer=49...&version=... mit Authorization: Bearer WHATSAPP_BRIDGE_SCHLUESSEL.
 * Jeder Abruf ist zugleich das Lebenszeichen der Bridge. Siehe src/lib/whatsapp/bridge.ts.
 */
import type { APIRoute } from 'astro';
import { json } from '../../../../lib/eingabe';
import { bridgeAusgeben, bridgeBerechtigt, bridgeLebenszeichen, bridgeModus } from '../../../../lib/whatsapp/bridge';

export const GET: APIRoute = async ({ request, url }) => {
  if (!bridgeBerechtigt(request)) return json(401, { fehler: 'Nicht berechtigt' });
  const p = url.searchParams;
  const verbunden = p.get('verbunden') === '1';
  await bridgeLebenszeichen(verbunden, (p.get('nummer') ?? '').replace(/\D/g, ''), p.get('version') ?? '');
  // Nur ausgeben, wenn der Bot auch auf die Bridge eingestellt ist und das Handy verbunden ist
  const nachrichten = bridgeModus() && verbunden ? await bridgeAusgeben() : [];
  return json(200, { nachrichten });
};
