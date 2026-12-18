import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { runQpdf } from '../../../../scripts/readerOracle.ts';
import { pt } from '../length/length.ts';

import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

it('writes optional content groups and a default configuration with a name, OFF and Locked that qpdf reads', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-ocg-'));
  try {
    const document = createDocument();
    const artwork = document.optionalContentGroup('Café', { locked: true });
    const white = document.optionalContentGroup('白ベタ', { visible: false });
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) }).draw(content => {
      content.optionalContent(white, drawing => {
        drawing.path(shape => shape.rect(2, 3, 4, 5));
        drawing.fill('nonzero');
      });
      content.optionalContent(artwork, drawing => {
        drawing.path(shape => shape.rect(8, 9, 10, 11));
        drawing.stroke();
      });
    });
    const file = path.join(directory, 'layers.pdf');
    await writeFile(file, document.save().toBytes());
    const check = await runQpdf(['--check', file]);
    expect(check.stderr).toBe('');
    const reported = await runQpdf(['--json', file]);
    const result: unknown = JSON.parse(reported.stdout);
    if (typeof result !== 'object' || result === null || !('qpdf' in result) || !Array.isArray(result.qpdf)) {
      throw new Error('qpdf omitted the PDF objects');
    }
    const objects: unknown = result.qpdf[1];
    const groups = ['3 0 R', '4 0 R'];
    expect(objects).toMatchObject({
      'obj:1 0 R': {
        value: {
          '/OCProperties': {
            '/OCGs': groups,
            '/D': { '/Name': 'u:Default', '/ON': ['3 0 R'], '/OFF': ['4 0 R'], '/Order': groups, '/RBGroups': [], '/Locked': ['3 0 R'] },
          },
        },
      },
      'obj:3 0 R': { value: { '/Type': '/OCG', '/Name': 'b:436166e9' } },
      'obj:4 0 R': { value: { '/Type': '/OCG', '/Name': 'u:白ベタ' } },
      'obj:5 0 R': { value: { '/Resources': { '/Properties': { '/MC0': '4 0 R', '/MC1': '3 0 R' } } } },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('writes a nested layer order with a label that qpdf reads', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-ocg-order-'));
  try {
    const document = createDocument();
    const artwork = document.optionalContentGroup('Café');
    const white = document.optionalContentGroup('白ベタ');
    const cut = document.optionalContentGroup('Cut');
    document.optionalContentGroup('Notes');
    document.optionalContentOrder([{ label: 'Plates', children: [{ group: white, children: [artwork] }] }, cut]);
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) }).draw(content => {
      content.optionalContent(artwork, drawing => {
        drawing.path(shape => shape.rect(8, 9, 10, 11));
        drawing.stroke();
      });
    });
    const file = path.join(directory, 'order.pdf');
    await writeFile(file, document.save().toBytes());
    const check = await runQpdf(['--check', file]);
    expect(check.stderr).toBe('');
    const reported = await runQpdf(['--json', file]);
    const result: unknown = JSON.parse(reported.stdout);
    if (typeof result !== 'object' || result === null || !('qpdf' in result) || !Array.isArray(result.qpdf)) {
      throw new Error('qpdf omitted the PDF objects');
    }
    const objects: unknown = result.qpdf[1];
    expect(objects).toMatchObject({
      'obj:1 0 R': {
        value: {
          '/OCProperties': {
            '/OCGs': ['3 0 R', '4 0 R', '5 0 R', '6 0 R'],
            '/D': { '/Order': [['u:Plates', '4 0 R', ['3 0 R']], '5 0 R', '6 0 R'] },
          },
        },
      },
      'obj:4 0 R': { value: { '/Type': '/OCG', '/Name': 'u:白ベタ' } },
      'obj:3 0 R': { value: { '/Type': '/OCG', '/Name': 'b:436166e9' } },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
