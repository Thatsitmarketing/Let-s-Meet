/** Tests der Knopfzuordnung im Bridge Modus (src/lib/whatsapp/bridge-knoepfe.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { knopfAusAntwort, textMitKnoepfen } from '../src/lib/whatsapp/bridge-knoepfe.ts';

const K = [
  { id: 'p_veraltet', titel: 'Wirkt veraltet' },
  { id: 'p_anfragen', titel: 'Bringt kaum Anfragen' },
  { id: 'p_anderes', titel: 'Etwas anderes' },
];

test('Zahl, Zahl mit Punkt und Keycap treffen den Knopf', () => {
  for (const [ein, id] of [
    ['1', 'p_veraltet'],
    ['2.', 'p_anfragen'],
    [' 3) ', 'p_anderes'],
    ['Nr. 2', 'p_anfragen'],
    ['2️⃣', 'p_anfragen'],
  ] as const) {
    assert.equal(knopfAusAntwort(ein, K)?.id, id, ein);
  }
});

test('Der Titel selbst trifft den Knopf, auch klein und mit Satzzeichen', () => {
  assert.equal(knopfAusAntwort('bringt kaum anfragen!', K)?.id, 'p_anfragen');
  assert.equal(knopfAusAntwort('Wirkt veraltet 😅', K)?.id, 'p_veraltet');
});

test('Freier Text und Zahlen außerhalb bleiben freier Text', () => {
  for (const ein of ['4', '12', 'Die Seite ist zu langsam', '2 Wochen', 'ja', '']) {
    assert.equal(knopfAusAntwort(ein, K), null, ein);
  }
  assert.equal(knopfAusAntwort('1', []), null);
});

test('Der Text nennt die Möglichkeiten nummeriert', () => {
  const t = textMitKnoepfen('Was stört dich?', K);
  assert.match(t, /^Was stört dich\?\n\n1️⃣ Wirkt veraltet\n2️⃣ Bringt kaum Anfragen\n3️⃣ Etwas anderes\n\nAntworte/);
  assert.equal(textMitKnoepfen('Nur Text', []), 'Nur Text');
});
