import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { ContentOperand } from '../parse/contentOperations.ts';
import type { SpaceComponents } from '../parse/inlineImageData.ts';
import type { Mode, StreamKind } from './paintGraph.ts';

import { hexText } from '../bytes/hexText.ts';
import { TEXT_SHOWING } from '../content/operands.ts';
import { latin1 } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { directValues, readContentByteSpans } from '../parse/contentOperations.ts';
import { inlineImageParameters } from '../parse/inlineImageParameters.ts';

const XOBJECT = pdfName('XObject').bytes;
const PATTERN = pdfName('Pattern').bytes;
const SHADING = pdfName('Shading').bytes;
const FONT = pdfName('Font').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const PROPERTIES = pdfName('Properties').bytes;
const DEFAULT_RGB = pdfName('DefaultRGB').bytes;
// ISO 32000-1:2008, 8.6.8, Table 74, and 8.9.7, Table 94: the names that are no ColorSpace resource, in an operand of cs and CS and in an inline image, besides those of DeviceRGB, which reads DefaultRGB.
const OPERAND_SPACES: ReadonlySet<string> = new Set(['DeviceGray', 'DeviceCMYK', 'Pattern']);
const INLINE_SPACES: ReadonlySet<string> = new Set([...OPERAND_SPACES, 'G', 'CMYK']);

/** A name whose value conversion reads, with `slot`, a small integer for its kind and name, which keys contain in place of the name. */
export type Read = (
  | { readonly kind: 'space'; readonly name: Uint8Array }
  | { readonly kind: 'default-rgb' }
  | { readonly kind: 'state'; readonly name: Uint8Array }
  | { readonly kind: 'image-mask'; readonly name: Uint8Array }
  | { readonly kind: 'type3-font'; readonly name: Uint8Array }
  | { readonly kind: 'overprint-names' }
  | { readonly kind: 'image-names' }
) & { readonly slot: number };

export type Intern = (text: string) => number;

/** A name that content looks up in a category of its resources, with `slot`, a small integer for the category and the name. */
export interface Lookup {
  readonly category: Uint8Array;
  readonly name: Uint8Array;
  readonly slot: number;
}

const nameRead = (reads: Map<string, Read>, intern: Intern, kind: 'space' | 'state' | 'image-mask' | 'type3-font', name: Uint8Array): void => {
  const text = `${kind} ${hexText(name)}`;
  if (!reads.has(text)) {
    reads.set(text, { kind, name, slot: intern(text) });
  }
};

const fixedRead = (reads: Map<string, Read>, intern: Intern, kind: 'default-rgb' | 'overprint-names' | 'image-names'): void => {
  if (!reads.has(kind)) {
    reads.set(kind, { kind, slot: intern(kind) });
  }
};

/** The read of the operand `name` of cs or CS. */
const operandSpaceRead = (reads: Map<string, Read>, intern: Intern, name: Uint8Array): void => {
  const text = latin1(name);
  if (text === 'DeviceRGB' || text === 'RGB') {
    // RGB names DeviceRGB where no resource defines it.
    fixedRead(reads, intern, 'default-rgb');
  }
  if (text !== 'DeviceRGB' && !OPERAND_SPACES.has(text)) {
    nameRead(reads, intern, 'space', name);
  }
};

/** The reads of `value`, the colour space of an inline image. */
const spaceRead = (reads: Map<string, Read>, intern: Intern, value: PdfDirectObject | undefined): void => {
  if (value?.kind === 'name') {
    const text = latin1(value.bytes);
    if (text === 'DeviceRGB' || text === 'RGB') {
      fixedRead(reads, intern, 'default-rgb');
    } else if (!INLINE_SPACES.has(text)) {
      nameRead(reads, intern, 'space', value.bytes);
    }
  } else if (value?.kind === 'array') {
    for (const item of value.items) {
      spaceRead(reads, intern, item);
    }
  }
};

const lookupAdd = (lookups: Map<string, Lookup>, intern: Intern, category: Uint8Array, value: ContentOperand | undefined): void => {
  if (value?.kind !== 'name') {
    return;
  }
  const text = `${latin1(category)} ${hexText(value.bytes)}`;
  if (!lookups.has(text)) {
    lookups.set(text, { category, name: value.bytes, slot: intern(`lookup ${text}`) });
  }
};

export interface StreamReads {
  readonly shows: boolean;
  readonly selectsIntent: boolean;
  readonly reads: Array<Read>;
  readonly masks: Array<Read>;
  readonly lookups: Array<Lookup>;
}

/**
 * The names whose values in its scope a stream's conversion depends on, taken from the operators that resolve them: the colour spaces cs, CS and inline images name, DefaultRGB where content reaches DeviceRGB, the graphics states gs selects, and, for content whose conversion adds overprint states or image XObjects, the names those take.
 * Names that Do, Tf, scn, SCN and sh select are not reads, because they select what the content paints rather than how it converts, and names in other operands are not read at all; the names that Do and Tf select are given apart, because under overprint mode 1 an image mask, which paints with the nonstroking colour, is converted as a path is, and what text in a Type 3 font paints depends on its glyphs.
 * In plan mode it also gives every name the operators look up in the stream's resources, those reads and the names Do, Tf, scn, SCN, sh, BDC and DP look up (ISO 32000-1:2008, Table 33), which Resources written for the stream from its scope must hold.
 * `components` gives the sizes of the spaces inline images name in its scope, which decide what is read as operators after them (8.9.7).
 */
export const readsOf = (
  bytes: StreamBytes,
  config: { mode: Mode; kind: StreamKind; maxNesting: number; intern: Intern; components: SpaceComponents },
): StreamReads => {
  const { mode, kind, maxNesting, intern, components } = config;
  const reads = new Map<string, Read>();
  const masks = new Map<string, Read>();
  const lookups = new Map<string, Lookup>();
  let shows = false;
  let selectsIntent = false;
  for (const operation of readContentByteSpans(bytes, maxNesting, undefined, components)) {
    const { operator, operands } = operation;
    const [operand] = operands;
    if (operator === 'gs' && operand?.kind === 'name') {
      nameRead(reads, intern, 'state', operand.bytes);
    }
    if (mode === 'intents') {
      continue;
    }
    shows ||= TEXT_SHOWING.has(operator);
    selectsIntent ||= operator === 'ri';
    if (operator === 'Do') {
      lookupAdd(lookups, intern, XOBJECT, operand);
      if (operand?.kind === 'name') {
        nameRead(masks, intern, 'image-mask', operand.bytes);
      }
    } else if (operator === 'Tf') {
      lookupAdd(lookups, intern, FONT, operand);
      if (operand?.kind === 'name') {
        nameRead(masks, intern, 'type3-font', operand.bytes);
      }
    } else if (operator === 'sh') {
      lookupAdd(lookups, intern, SHADING, operand);
    } else if (operator === 'scn' || operator === 'SCN') {
      lookupAdd(lookups, intern, PATTERN, operands.at(-1));
    } else if (operator === 'BDC' || operator === 'DP') {
      // ISO 32000-1:2008, 14.6.2: the property list operand of BDC and DP is a dictionary or the name of one in the Properties subdictionary.
      lookupAdd(lookups, intern, PROPERTIES, operands[1]);
    }
    if ((operator === 'cs' || operator === 'CS') && operand?.kind === 'name') {
      operandSpaceRead(reads, intern, operand.bytes);
    } else if (operator === 'rg' || operator === 'RG') {
      fixedRead(reads, intern, 'default-rgb');
    } else if (operator === 'BI' && operation.inlineImage !== undefined) {
      // ISO 32000-1:2008, 8.9.7, Table 93: an inline image names its colour space by CS or ColorSpace, and converting one in RGB or in an Indexed space over RGB reads DefaultRGB.
      fixedRead(reads, intern, 'default-rgb');
      fixedRead(reads, intern, 'image-names');
      const space = inlineImageParameters(directValues(operation.inlineImage.parameters)).get('ColorSpace');
      if (space !== undefined) {
        spaceRead(reads, intern, space);
      }
    }
  }
  if (mode === 'plan' && kind !== 'page' && kind !== 'glyph') {
    fixedRead(reads, intern, 'overprint-names');
  }
  for (const read of mode === 'plan' ? reads.values() : []) {
    if (read.kind === 'space') {
      lookupAdd(lookups, intern, COLOR_SPACE, { kind: 'name', bytes: read.name });
    } else if (read.kind === 'default-rgb') {
      lookupAdd(lookups, intern, COLOR_SPACE, { kind: 'name', bytes: DEFAULT_RGB });
    } else if (read.kind === 'state') {
      lookupAdd(lookups, intern, EXT_G_STATE, { kind: 'name', bytes: read.name });
    }
  }
  return { reads: [...reads.values()], masks: [...masks.values()], lookups: [...lookups.values()], shows, selectsIntent };
};
