import type { DocumentInternals } from '../document/documentInternals.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { EncodingTable } from '../font/encoding/simpleEncodings.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { Interpretation, Invocation, Scope, ShownFont } from './paintGraph.ts';
import type { SelectedFont, TextFont } from './rewriteContent.ts';
import type { ScanScopes } from './scanScopes.ts';

import { hexText } from '../bytes/hexText.ts';
import { simpleGlyphNames } from '../font/simpleFont.ts';
import { dictionaryOf, nameEquals, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName } from '../object/pdfObject.ts';

import { OTHER_FONT } from './paintGraph.ts';
import { directFontKey } from './resourceCarriers.ts';
import { glyphProcedure, NO_DESCRIPTOR } from './type3Glyphs.ts';

const FONT = pdfName('Font').bytes;
const RESOURCES = pdfName('Resources').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const CHAR_PROCS = pdfName('CharProcs').bytes;
const ENCODING = pdfName('Encoding').bytes;
const DIFFERENCES = pdfName('Differences').bytes;
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
const NULL = { kind: 'null' } as const satisfies PdfDirectObject;

/** Whether text with the character codes `codes` can paint anything in the text rendering mode `mode`: mode 3 is the only one that "shall have any effect on text displayed in a Type 3 font" (ISO 32000-1:2008, 9.3.6), and it paints no glyph of any font, nor does text without a code (9.4.3). */
export const paintsText = (mode: number, codes: Uint8Array): boolean => mode !== 3 && codes.some(byte => byte !== 0);

/** The fonts that content shows text in, and the procedures of the Type 3 glyphs that the text names. */
export class ShownFonts {
  private readonly scopes: ScanScopes;
  private readonly internals: DocumentInternals;
  private readonly budget: WorkBudget;
  private readonly fonts = new Map<string, ShownFont>();
  private readonly glyphNames = new Map<number, EncodingTable>();
  /** The glyph procedure each code of a font names, by font, or null for a code that names none. */
  private readonly glyphs = new Map<number, Array<PdfReference | null>>();
  private readonly shownGlyphs = new Map<string, ReadonlyArray<PdfReference>>();
  private readonly walked = new Set<PdfObject>();

  constructor(scopes: ScanScopes, internals: DocumentInternals, budget: WorkBudget) {
    this.scopes = scopes;
    this.internals = internals;
    this.budget = budget;
  }

  /** The font that `font`, held by a use of `interpretation`, names for `invocation`: the font the invocation starts with, or one its content selects in its own scope. */
  bind(invocation: Invocation, interpretation: Interpretation, font: TextFont | undefined): ShownFont {
    return font === interpretation.start.font ? invocation.start.font : this.selected(invocation.scope, font);
  }

  /** The font that content whose names resolve in `scope` selects as `font`. */
  selected(scope: Scope, font: SelectedFont | undefined): ShownFont {
    if (font === undefined) {
      return OTHER_FONT;
    }
    if (font.kind === 'state') {
      return this.fontFor(font.font, { category: undefined, name: undefined, scope });
    }
    // Invocations that convert alike share one interpretation, so a font that Tf selects is looked up in the invocation's own scope.
    const category = scope.entries.get(FONT);
    return this.fontFor(this.scopes.dictionary(category)?.get(font.name), { category, name: font.name, scope });
  }

  // ISO 32000-1:2008, Table 112: a Type 3 font's glyphs name the resources of its Resources; a font whose Resources is missing takes the page's.
  private fontFor(value: PdfDirectObject | undefined, place: { category: PdfDirectObject | undefined; name: Uint8Array | undefined; scope: Scope }): ShownFont {
    const { category, name, scope } = place;
    let id: string | undefined;
    if (value?.kind === 'reference') {
      id = referenceKey(value);
    } else if (name !== undefined) {
      // A font stored directly has no reference, so the carrier listing keys it by the Font category it sits in, or for a direct category by its holder.
      id = directFontKey(category?.kind === 'reference' ? referenceKey(category) : scope.holder, name);
    }
    if (id === undefined) {
      return OTHER_FONT;
    }
    const known = this.fonts.get(id);
    if (known !== undefined) {
      return known;
    }
    const entries = dictionaryOf(this.scopes.lookUp(value));
    if (entries === undefined || !nameEquals(this.scopes.lookUp(entries.get(SUBTYPE)), 'Type3')) {
      this.fonts.set(id, OTHER_FONT);
      return OTHER_FONT;
    }
    const uid = this.scopes.intern(`font ${id}`);
    const resourcesValue = entries.get(RESOURCES);
    const key = value?.kind !== 'reference' && resourcesValue?.kind === 'reference' ? referenceKey(resourcesValue) : id;
    const font: ShownFont = {
      id,
      uid,
      type3: { entries, scope: this.scopes.resourcesScope(resourcesValue, key), charProcs: this.scopes.dictionary(entries.get(CHAR_PROCS)) },
    };
    this.fonts.set(id, font);
    return font;
  }

  /**
   * The glyph names of a Type 3 font by character code, read once per font.
   * ISO 32000-1:2008, 9.6.6.1: they come from the Differences array of the font's encoding dictionary, which fonts can share, so walking an array that another font walked costs a step for each item and for each byte of the names it holds.
   */
  private namesOf(font: ShownFont, entries: PdfDictionaryEntries): EncodingTable {
    const known = this.glyphNames.get(font.uid);
    if (known !== undefined) {
      return known;
    }
    const encoding = this.scopes.lookUp(entries.get(ENCODING));
    const differences = encoding?.kind === 'dictionary' ? this.scopes.lookUp(encoding.entries.get(DIFFERENCES)) : undefined;
    const items = (differences?.kind === 'array' ? differences.items : []).map(item => {
      const found = this.scopes.lookUp(item);
      return found?.kind === 'integer' || found?.kind === 'name' ? found : NULL;
    });
    if (differences?.kind === 'array') {
      if (this.walked.has(differences)) {
        this.budget.charge(items.reduce((steps, item) => steps + 1 + (item.kind === 'name' ? item.bytes.length : 0), 0));
      }
      this.walked.add(differences);
    }
    // The Encoding is handed over with the parts the scan looked up in place of their references, so that reading it looks nothing up again.
    let read: PdfDirectObject | undefined = encoding?.kind === 'name' ? encoding : undefined;
    if (encoding?.kind === 'dictionary') {
      const shown = new PdfDictionaryEntries();
      const base = this.scopes.lookUp(encoding.entries.get(BASE_ENCODING));
      if (base?.kind === 'name') {
        shown.set(BASE_ENCODING, base);
      }
      if (differences?.kind === 'array') {
        shown.set(DIFFERENCES, pdfArray(items));
      }
      read = pdfDictionary(shown);
    }
    const { names } = simpleGlyphNames({
      source: this.internals,
      font: new PdfDictionaryEntries(read === undefined ? [] : [[ENCODING, read]]),
      subtype: 'Type3',
      descriptor: NO_DESCRIPTOR,
    });
    this.glyphNames.set(font.uid, names);
    return names;
  }

  /** The steps of binding `font`, held by a use of `interpretation`: a font that Tf selects is looked up by its name. */
  bindCost(interpretation: Interpretation, font: TextFont | undefined): number {
    return font === undefined || font === interpretation.start.font || font.kind === 'state' ? 0 : font.name.length;
  }

  /** The distinct glyph procedures that the codes `codes` of `font` name, each code looked up in the font's Encoding and CharProcs once for the scan and each set of codes resolved once. */
  glyphsShown(font: ShownFont, entries: PdfDictionaryEntries, charProcs: PdfDictionaryEntries, codes: Uint8Array): ReadonlyArray<PdfReference> {
    const key = `${String(font.uid)} ${hexText(codes)}`;
    const known = this.shownGlyphs.get(key);
    if (known !== undefined) {
      return known;
    }
    let procedures = this.glyphs.get(font.uid);
    if (procedures === undefined) {
      procedures = [];
      this.glyphs.set(font.uid, procedures);
    }
    const names = this.namesOf(font, entries);
    const shown = new Map<string, PdfReference>();
    for (let code = 0; code < 256; code++) {
      if (((codes[code >> 3] ?? 0) & (1 << (code % 8))) === 0) {
        continue;
      }
      let procedure = procedures[code];
      if (procedure === undefined) {
        procedure = glyphProcedure(charProcs, names[code]);
        procedures[code] = procedure;
      }
      if (procedure !== null) {
        shown.set(referenceKey(procedure), procedure);
      }
    }
    const glyphs = [...shown.values()];
    this.shownGlyphs.set(key, glyphs);
    return glyphs;
  }
}
