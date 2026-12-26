import type { MemoryStreamBytes } from '../object/streamBytes.ts';
import type { ContentOperand, InlineImage } from './contentOperations.ts';

import { latin1 } from '../object/objectValues.ts';

/** A category of a resource dictionary that content operators name entries of (ISO 32000-1:2008, 7.8.3, Table 33). */
export type ResourceCategory = 'XObject' | 'Font' | 'ExtGState' | 'ColorSpace' | 'Pattern' | 'Shading' | 'Properties';

// The operators whose first operand names a resource, with its category.
const FIRST_OPERAND: ReadonlyMap<string, ResourceCategory> = new Map([
  ['Do', 'XObject'],
  ['Tf', 'Font'],
  ['gs', 'ExtGState'],
  ['sh', 'Shading'],
]);

// 8.6.8, Table 74: cs and CS take these names as the colour space family itself, not as a ColorSpace resource.
const FAMILIES: ReadonlySet<string> = new Set(['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'Pattern']);

// 8.9.7, Table 93: an inline image's ColorSpace entry names a colour space in the ColorSpace resources unless it names one of these families, written in full or as an abbreviation of Table 94, which "always identify the corresponding colour spaces directly".
const INLINE_FAMILIES: ReadonlySet<string> = new Set(['G', 'RGB', 'CMYK', 'I', 'DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'Indexed']);
const INLINE_SPACE_KEYS: ReadonlySet<string> = new Set(['CS', 'ColorSpace']);

/**
 * Calls `use` with the category and name of each resource an operation looks up, given its operator and its operands (ISO 32000-1:2008, 7.8.3): Do an XObject, Tf a font, gs a graphics state parameter dictionary, sh a shading, cs and CS a colour space unless the name is a family (8.6.8, Table 74), scn and SCN a pattern by their last operand, BDC and DP a property list by name (14.6, Table 320), and an inline image a colour space by its ColorSpace entry, abbreviated or not, unless the name is a family or its abbreviation (8.9.7, Tables 93 and 94).
 */
export const forEachNameUse = (
  operator: string,
  values: ReadonlyArray<ContentOperand>,
  image: InlineImage<MemoryStreamBytes> | undefined,
  use: (category: ResourceCategory, name: Uint8Array) => void,
): void => {
  const first = FIRST_OPERAND.get(operator);
  const head = values[0];
  if (first !== undefined) {
    if (head?.kind === 'name') {
      use(first, head.bytes);
    }
  } else if (operator === 'cs' || operator === 'CS') {
    if (head?.kind === 'name' && !FAMILIES.has(latin1(head.bytes))) {
      use('ColorSpace', head.bytes);
    }
  } else if (operator === 'scn' || operator === 'SCN') {
    const last = values.at(-1);
    if (last?.kind === 'name') {
      use('Pattern', last.bytes);
    }
  } else if (operator === 'BDC' || operator === 'DP') {
    const second = values[1];
    if (second?.kind === 'name') {
      use('Properties', second.bytes);
    }
  } else if (image !== undefined) {
    const { parameters } = image;
    for (let index = 0; index + 1 < parameters.length; index += 2) {
      const key = parameters[index];
      const value = parameters[index + 1];
      if (key?.kind === 'name' && INLINE_SPACE_KEYS.has(latin1(key.bytes)) && value?.kind === 'name' && !INLINE_FAMILIES.has(latin1(value.bytes))) {
        use('ColorSpace', value.bytes);
      }
    }
  }
};
