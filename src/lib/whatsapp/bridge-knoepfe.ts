/**
 * Antwortknöpfe im Bridge Modus (seit 2026-12-14). Ein normales WhatsApp Konto kann keine echten
 * Knöpfe senden. Die Möglichkeiten stehen deshalb nummeriert im Text, und eine Antwort "2" oder der
 * Titel selbst zählt als Druck auf den Knopf. Ohne Abhängigkeiten, damit `pnpm test` es direkt prüft
 * (tests/bridge-knoepfe.test.ts).
 */

export interface BridgeKnopf {
  id: string;
  titel: string;
}

const ZIFFERN = ['1️⃣', '2️⃣', '3️⃣'];

/** Text mit nummerierten Antwortmöglichkeiten darunter. */
export function textMitKnoepfen(text: string, knoepfe: BridgeKnopf[]) {
  if (!knoepfe.length) return text;
  const zeilen = knoepfe.slice(0, 3).map((k, i) => `${ZIFFERN[i]} ${k.titel}`);
  return `${text}\n\n${zeilen.join('\n')}\n\nAntworte einfach mit der Zahl oder in eigenen Worten.`;
}

const klein = (t: string) =>
  t
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{20E3}]/gu, '')
    .replace(/[.!,;:'"„“”‚‘’()]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Welcher Knopf ist gemeint? "2", "2.", "2)", "Nr 2", "2️⃣" oder genau der Titel (auch ohne
 * Satzzeichen und Emojis). Alles andere ist freier Text: null, der Bot liest es wie bisher.
 */
export function knopfAusAntwort(text: string, knoepfe: BridgeKnopf[]): BridgeKnopf | null {
  if (!knoepfe.length) return null;
  const roh = text.normalize('NFKC').trim();
  const keycap = ZIFFERN.findIndex((z) => roh === z || roh === z.replace('️', ''));
  if (keycap >= 0) return knoepfe[keycap] ?? null;
  const t = klein(roh);
  const zahl = /^(?:nr|nummer|option|antwort)? ?([1-3])$/.exec(t);
  if (zahl) return knoepfe[Number(zahl[1]) - 1] ?? null;
  return knoepfe.find((k) => klein(k.titel) === t) ?? null;
}
