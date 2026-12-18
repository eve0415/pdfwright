import { describe, expect, it } from 'vitest';

import { buildPdf } from '../../testing/pdfBuilder.ts';

import { layersPanel } from './layersPanelExample.ts';

// A file with groups Art, Cut and White, whose default configuration turns Cut off and locks it, behind `defaults`.
const layered = (defaults: string): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R]/D<</OFF[11 0 R]/Locked[11 0 R]${defaults}>>>>>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
        { number: 10, body: '<</Type/OCG/Name(Art)>>' },
        { number: 11, body: '<</Type/OCG/Name(Cut)>>' },
        { number: 12, body: '<</Type/OCG/Name(White)>>' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

describe('layersPanel', () => {
  it('indents the children of a group and the groups under a label as the Order nests them', () => {
    expect(layersPanel(layered('/Order[10 0 R[12 0 R][(Finishing)11 0 R]]'))).toStrictEqual(['[x] Art', '  [x] White', 'Finishing', '  [ ] Cut (locked)']);
  });

  it('lists the groups as OCGs does without an Order, and none for an empty one', () => {
    expect(layersPanel(layered(''))).toStrictEqual(['[x] Art', '[ ] Cut (locked)', '[x] White']);
    expect(layersPanel(layered('/Order[]'))).toStrictEqual([]);
  });
});
