/**
 * Schnittstelle für Landingpages ohne Playbook (serverseitig, nie aus dem Browser), erste Quelle
 * ist der Website Entwurf Funnel. POST JSON { quelle, name, email, telefon?, unternehmen?,
 * antworten?: [{ frage, antwort }], seite?, dublette?, utm?: { source, medium, campaign, content, term },
 * fbclid?, gclid?, referrer? } mit Authorization: Bearer ANFRAGE_SCHLUESSEL. Die Herkunft (utm, Klick-IDs)
 * wird nicht gespeichert, nur an den Close Automaten weitergereicht.
 * Antwort { id }. Legt Kontakt und Anfrage an und meldet sie an den Close Automaten.
 */
import type { APIRoute } from 'astro';
import { buero } from '../../lib/abfragen';
import { anfrageAnlegen, anfrageBerechtigt, ANFRAGE_QUELLEN, istAnfrageQuelle } from '../../lib/anfragen';
import { crmMelden } from '../../lib/crm';
import { emailGueltig, json, telefonGueltig, trimmen } from '../../lib/eingabe';
import { antwortenPruefen } from '../../lib/playbooks';

export const POST: APIRoute = async ({ request, locals }) => {
  if (!anfrageBerechtigt(request)) return json(401, { fehler: 'Nicht berechtigt' });

  let d: Record<string, unknown>;
  try {
    d = (await request.json()) as Record<string, unknown>;
  } catch {
    return json(400, { fehler: 'Ungültige Anfrage' });
  }

  const quelle = trimmen(d.quelle, 40);
  const name = trimmen(d.name, 120);
  const email = trimmen(d.email, 180).toLowerCase();
  const telefonRoh = trimmen(d.telefon, 40);
  const unternehmen = trimmen(d.unternehmen, 160) || null;
  const seite = trimmen(d.seite, 500) || null;
  const dublette = d.dublette === true;
  const antworten = antwortenPruefen(d.antworten);
  // Herkunft der Anfrage (UTM, Klick-IDs), seit 2026-12-03. Wird nicht gespeichert,
  // nur an den Close Automaten weitergereicht, der sie in die UTM-Felder schreibt.
  const herkunft = herkunftPruefen(d);

  const felder: Record<string, string> = {};
  if (!istAnfrageQuelle(quelle)) felder.quelle = 'Unbekannte Quelle';
  if (name.length < 2) felder.name = 'Name fehlt';
  if (!emailGueltig(email)) felder.email = 'E Mail ungültig';
  if (Object.keys(felder).length || !istAnfrageQuelle(quelle)) return json(422, { felder });

  const gastgeber = await buero();
  if (!gastgeber) return json(503, { fehler: 'Kein Büro eingerichtet' });

  // Eine ungültige Nummer verhindert die Anfrage nicht, sie wird nur nicht gespeichert
  const telefon = telefonRoh && telefonGueltig(telefonRoh) ? telefonRoh : null;
  const { id, erstelltAm } = await anfrageAnlegen(gastgeber.id, { quelle, name, email, telefon, unternehmen, antworten, seite, dublette });

  // Lead in Close (Close Automat), im Hintergrund nach der Antwort
  locals.cfContext.waitUntil(
    crmMelden('anfrage.eingegangen', {
      anfrage_id: id,
      quelle,
      quelle_name: ANFRAGE_QUELLEN[quelle].name,
      landingpage: ANFRAGE_QUELLEN[quelle].landingpage,
      seite,
      name,
      email,
      telefon: telefonRoh || null,
      unternehmen,
      antworten,
      dublette,
      ...herkunft,
      zeit: erstelltAm,
    }),
  );
  return json(200, { id });
};

/** UTM-Parameter und Klick-IDs aus der Landingpage, bereinigt und gekuerzt. */
function herkunftPruefen(d: Record<string, unknown>) {
  const text = (w: unknown, max: number) => (typeof w === 'string' ? w.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');
  const roh = d.utm && typeof d.utm === 'object' ? (d.utm as Record<string, unknown>) : {};
  const utm: Record<string, string> = {};
  for (const k of ['source', 'medium', 'campaign', 'content', 'term']) {
    const w = text(roh[k], 200);
    if (w) utm[k] = w;
  }
  const kennung = (w: unknown) => {
    const t = text(w, 300);
    return /^[\w-]{10,300}$/.test(t) ? t : undefined;
  };
  const referrer = text(d.referrer, 500);
  return {
    utm,
    fbclid: kennung(d.fbclid),
    gclid: kennung(d.gclid),
    referrer: /^https?:\/\//.test(referrer) ? referrer : undefined,
  };
}
