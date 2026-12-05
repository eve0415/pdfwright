import type { TestObject } from '../../testing/pdfBuilder.ts';

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { expect, it } from 'vitest';

import { runText } from '../../../../../scripts/readerOracle.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { defaultCmykProfile } from './defaultCmykProfile.ts';
import { RenderColours } from './renderColour.ts';

const fixturePath = (name: string): string => fileURLToPath(new URL(`../../../../../tests/fixtures/icc/${name}`, import.meta.url));

// Every CMYK colour with each component one of 0, 0.2, 0.45, 0.7 and 1: 625 colours.
const STEPS = [0, 0.2, 0.45, 0.7, 1];
const GRID = Array.from({ length: STEPS.length ** 4 }, (_, index) =>
  [0, 1, 2, 3].map(axis => STEPS[Math.floor(index / STEPS.length ** axis) % STEPS.length] ?? 0),
);

// The sRGB levels a document's DeviceCMYK paints convert to, with `catalog` entries such as an output intent.
const rendered = (catalog: string, objects: ReadonlyArray<TestObject>): Array<Array<number>> =>
  inOperation(() => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: '0 0 0 1 k 0 0 1 1 re f' }], objects, catalog }));
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const space = new RenderColours(internals).resolve({ kind: 'name', bytes: new TextEncoder().encode('DeviceCMYK') }, undefined);
    if (space.kind !== 'colour') {
      throw new Error('DeviceCMYK converts no colours');
    }
    return GRID.map(colour => {
      const value = space.toSrgb(colour);
      return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
    });
  });

// LittleCMS 2.16 through the profile into the ICC's sRGB2014, relative colorimetric with black point compensation, components in percent.
const littleCms = async (profile: string): Promise<Array<Array<number>>> => {
  const input = GRID.map(colour => colour.map(component => String(component * 100)).join(' ')).join('\n');
  const output = await runText('transicc', [`-i${profile}`, `-o${fixturePath('sRGB2014.icc')}`, '-t1', '-b', '-n'], `${input}\n`);
  const rows = output
    .trim()
    .split(/\r?\n/u)
    .map(line => line.trim().split(/\s+/u).map(Number))
    .filter(row => row.length === 3 && row.every(value => Number.isFinite(value)));
  if (rows.length !== GRID.length) {
    throw new Error(`transicc gave ${String(rows.length)} colours for ${String(GRID.length)}`);
  }
  return rows;
};

const largestDifference = (ours: ReadonlyArray<ReadonlyArray<number>>, reference: ReadonlyArray<ReadonlyArray<number>>): number =>
  Math.max(...ours.flatMap((row, index) => row.map((value, channel) => Math.abs(value - (reference[index]?.[channel] ?? Number.NaN)))));

it('converts DeviceCMYK through the built-in profile within 2 levels of LittleCMS', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-cmyk-'));
  try {
    // The bytes the library ships, not the published file.
    const profile = path.join(directory, 'default-cmyk.icc');
    await writeFile(profile, defaultCmykProfile().bytes);
    expect(largestDifference(rendered('', []), await littleCms(profile))).toBeLessThanOrEqual(2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('converts DeviceCMYK through the FOGRA28L output intent within 2 levels of LittleCMS', async () => {
  const hex = [...(await readFile(fixturePath('fogra28l.icc')))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const objects = [{ number: 100, body: streamBody('/N 4/Filter/ASCIIHexDecode', `${hex}>`) }];
  const catalog = '/OutputIntents[<</Type/OutputIntent/S/GTS_PDFX/OutputConditionIdentifier(FOGRA28L)/DestOutputProfile 100 0 R>>]';
  expect(largestDifference(rendered(catalog, objects), await littleCms(fixturePath('fogra28l.icc')))).toBeLessThanOrEqual(2);
});

// Resolves DeviceGray under a resources dictionary of 5,000 values that only the resolver could hold, and gives a weak reference to it.
const resolvedUnder = (colours: RenderColours): WeakRef<PdfDictionaryEntries> => {
  const resources = new PdfDictionaryEntries([
    [pdfName('Junk').bytes, { kind: 'array', items: Array.from({ length: 5000 }, (_, index) => pdfInteger(index)) }],
  ]);
  inOperation(() => colours.resolve(pdfName('DeviceGray'), resources));
  return new WeakRef(resources);
};

it('keeps no resources dictionary alive that it kept a space under', async () => {
  // Node gives `gc` to a new context once the flag is set; a turn of the event loop before and after collecting lets nothing on the stack hold the dictionary.
  setFlagsFromString('--expose-gc');
  const internals = inOperation(() => internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '0.5 g 0 0 1 1 re f' }] }))));
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  const colours = new RenderColours(internals);
  const reference = resolvedUnder(colours);
  const kept = inOperation(() => colours.resolve(pdfName('DeviceGray'), undefined));
  await nextTurn(0);
  runInNewContext('gc()');
  await nextTurn(0);
  expect([reference.deref(), kept.kind, colours.keptBytes]).toStrictEqual([undefined, 'colour', 0]);
});
