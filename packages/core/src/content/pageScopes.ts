import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';

import { createInheritedCache, effectiveResources, inherited } from '../document/loadedPage.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { dictionaryOf, nameEquals, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { shadingPatternState } from '../resourceGraph/shadingPatternState.ts';

import { inlineSpaceComponents } from './defaultColorSpace.ts';
import { SpaceScopes } from './spaceScopes.ts';

const RESOURCES = pdfName('Resources').bytes;
const FONT = pdfName('Font').bytes;
const XOBJECT = pdfName('XObject').bytes;
const PATTERN = pdfName('Pattern').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const CHAR_PROCS = pdfName('CharProcs').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const SOFT_MASK = pdfName('SMask').bytes;
const GROUP = pdfName('G').bytes;
const ANNOTS = pdfName('Annots').bytes;
const APPEARANCES = pdfName('AP').bytes;
const APPEARANCE_STATES = ['N', 'R', 'D'].map(state => pdfName(state).bytes);

/** What the walk reads a value as. A content stream is one thing whether a form, a pattern, a glyph description, a soft-mask group or an appearance. */
type Role = 'resources' | 'fonts' | 'contents' | 'states' | 'font' | 'content' | 'state' | 'mask' | 'annotations' | 'annotation' | 'appearances';

/** A value still to be read, and the node that holds it. */
interface Held {
  readonly role: Role;
  readonly value: PdfDirectObject | undefined;
  readonly holder: number;
}

/**
 * The pages of a document by the content they can paint, for content without Resources of its own, whose names are looked up in those of the page (ISO 32000-1:2008, 7.8.3 and 9.6.5, Table 112). Pages that share one resource dictionary stand for one another, by the first of them.
 * The pages are gone through once, down their resources and the appearances of their annotations, each object once however many pages reach it: what holds it is kept, and the pages that reach content are found from there. A page reaches content that its resources name, whether or not it paints it.
 */
export class PageScopes {
  private readonly internals: DocumentInternals;
  private readonly inheritance = createInheritedCache();
  /** The first page with each resource dictionary, each of which is the node of its index. */
  private readonly pages: Array<PageEntry> = [];
  private readonly nodes = new Map<string, number>();
  /** The nodes that hold each node; none for a page. */
  private readonly holders: Array<Array<number>> = [];
  private readonly held: Array<Held> = [];
  /** For each node, the nearest that no other node alone holds, itself or above it, which the same pages reach. */
  private readonly tops: Array<number> = [];
  /** The scopes of those. */
  private readonly known = new Map<number, SpaceScopes<PageEntry> | undefined>();
  /** Every page; undefined for a document without pages. */
  readonly every: SpaceScopes<PageEntry> | undefined;

  constructor(internals: DocumentInternals) {
    this.internals = internals;
    this.walk();
    // A node is numbered after the first that holds it, whose own top is then known.
    for (const [node, [first, ...others]] of this.holders.entries()) {
      this.tops.push(first === undefined || others.length > 0 ? node : (this.tops[first] ?? node));
    }
    this.every = this.scopes(this.pages);
  }

  /** The pages that reach the content stream `reference`; undefined when none does. */
  of(reference: PdfReference): SpaceScopes<PageEntry> | undefined {
    const node = this.tops[this.nodes.get(`content ${referenceKey(reference)}`) ?? -1];
    if (node === undefined) {
      return undefined;
    }
    if (!this.known.has(node)) {
      this.known.set(node, this.scopes(this.above(node).flatMap(index => this.pages[index] ?? [])));
    }
    return this.known.get(node);
  }

  private scopes([first, ...others]: ReadonlyArray<PageEntry>): SpaceScopes<PageEntry> | undefined {
    const { objects } = this.internals;
    return first === undefined
      ? undefined
      : new SpaceScopes([first, ...others], page =>
          inlineSpaceComponents(
            value => objects.deref(value),
            () => effectiveResources(objects, page, this.inheritance),
          ),
        );
  }

  // The nodes of the pages that reach `from`, ascending.
  private above(from: number): ReadonlyArray<number> {
    const pages: Array<number> = [];
    const seen = new Set([from]);
    // A set goes on to what is added to it while it is walked.
    for (const node of seen) {
      if (node < this.pages.length) {
        pages.push(node);
        continue;
      }
      const holders = this.holders[node] ?? [];
      chargeItems(holders.length);
      for (const holder of holders) {
        seen.add(holder);
      }
    }
    return pages.sort((left, right) => left - right);
  }

  private walk(): void {
    const { objects, pages } = this.internals;
    const dictionaries = new Map<string, number>();
    const resourcesOf = pages.map(page => {
      const found = this.tolerant(() => inherited(objects, page, { key: RESOURCES, cache: this.inheritance }));
      const key = found?.value.kind === 'reference' ? `object ${referenceKey(found.value)}` : `in ${referenceKey(found?.from ?? page.reference)}`;
      let node = dictionaries.get(key);
      if (node === undefined) {
        node = this.pages.length;
        dictionaries.set(key, node);
        this.pages.push(page);
        this.holders.push([]);
        this.held.push({ role: 'resources', value: found?.value, holder: node });
      }
      return node;
    });
    for (const [index, page] of pages.entries()) {
      const annotations = dictionaryOf(this.read(page.reference))?.get(ANNOTS);
      this.held.push({ role: 'annotations', value: annotations, holder: resourcesOf[index] ?? 0 });
    }
    for (let next = this.held.pop(); next !== undefined; next = this.held.pop()) {
      const node = this.enter(next);
      const object = node === undefined ? undefined : this.read(next.value);
      if (node !== undefined && object !== undefined) {
        this.expand(next.role, object, node);
      }
    }
  }

  // The node of a value to be read: its own, or for a direct value the one that holds it. Undefined for a value that is absent or was read before, whose holder is kept.
  private enter({ role, value, holder }: Held): number | undefined {
    if (value?.kind !== 'reference') {
      return value === undefined ? undefined : holder;
    }
    const key = `${role} ${referenceKey(value)}`;
    const known = this.nodes.get(key);
    if (known !== undefined) {
      this.holders[known]?.push(holder);
      return undefined;
    }
    const node = this.holders.length;
    this.nodes.set(key, node);
    this.holders.push([holder]);
    return node;
  }

  private tolerant<Value>(read: () => Value): Value | undefined {
    try {
      return read();
    } catch (error: unknown) {
      // Whatever reads the content reports what cannot be read.
      if (isUnreadableObject(error)) {
        return undefined;
      }
      throw error;
    }
  }

  private read(value: PdfDirectObject | undefined): PdfObject | undefined {
    return this.tolerant(() => this.internals.objects.deref(value));
  }

  private entries(role: Role, entries: PdfDictionaryEntries, holder: number): void {
    chargeItems(entries.size);
    for (const [, value] of entries.entries()) {
      this.held.push({ role, value, holder });
    }
  }

  private expand(role: Role, object: PdfObject, holder: number): void {
    const entries = dictionaryOf(object);
    const hold = (as: Role, value: PdfDirectObject | undefined): void => {
      this.held.push({ role: as, value, holder });
    };
    if (role === 'annotations') {
      const items = object.kind === 'array' ? object.items : [];
      chargeItems(items.length);
      for (const annotation of items) {
        hold('annotation', annotation);
      }
      return;
    }
    if (entries === undefined) {
      return;
    }
    switch (role) {
      case 'resources': {
        hold('fonts', entries.get(FONT));
        hold('contents', entries.get(XOBJECT));
        hold('contents', entries.get(PATTERN));
        hold('states', entries.get(EXT_G_STATE));
        break;
      }
      case 'fonts': {
        this.entries('font', entries, holder);
        break;
      }
      case 'contents': {
        this.entries('content', entries, holder);
        break;
      }
      case 'states': {
        this.entries('state', entries, holder);
        break;
      }
      case 'font': {
        if (nameEquals(this.read(entries.get(SUBTYPE)), 'Type3')) {
          const resources = entries.get(RESOURCES);
          hold('resources', resources);
          // Only the glyph descriptions of a font without Resources take the page's.
          if (dictionaryOf(this.read(resources)) === undefined) {
            hold('contents', entries.get(CHAR_PROCS));
          }
        }
        break;
      }
      case 'content': {
        if (object.kind === 'stream') {
          hold('resources', entries.get(RESOURCES));
        }
        hold(
          'state',
          shadingPatternState(object, value => this.read(value)),
        );
        break;
      }
      case 'state': {
        const font = this.read(entries.get(FONT));
        hold('font', font?.kind === 'array' ? font.items[0] : undefined);
        hold('mask', entries.get(SOFT_MASK));
        break;
      }
      case 'mask': {
        hold('content', entries.get(GROUP));
        break;
      }
      case 'annotation': {
        hold('appearances', entries.get(APPEARANCES));
        break;
      }
      case 'appearances': {
        // ISO 32000-1:2008, 12.5.5, Table 168: an appearance is a stream, or a dictionary of streams by appearance state.
        for (const state of APPEARANCE_STATES) {
          const appearance = entries.get(state);
          hold(this.read(appearance)?.kind === 'stream' ? 'content' : 'contents', appearance);
        }
        break;
      }
    }
  }
}
