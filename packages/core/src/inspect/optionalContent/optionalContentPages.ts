import type { ObjectReader } from '../../content/defaultColorSpace.ts';
import type { InspectWarning } from '../../content/inspectWarning.ts';
import type { InterpreterLimits, InterpretOptions, MarkedContent, PaintEvent } from '../../content/interpreter.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { CMapProvider } from '../../font/cmap/cmapProvider.ts';
import type { PdfDirectObject } from '../../object/pdfObject.ts';
import type { HeldBytes } from '../../operation/heldBytes.ts';

import { colorSpaceFamily } from '../../content/defaultColorSpace.ts';
import { HELD_FONTS_HELD } from '../../content/fontSelections.ts';
import { PageWarnings } from '../../content/inspectWarning.ts';
import { CLIP_PATHS_HELD, INSPECTION_KEPT_CONTENT_LIMITS, interpretPage } from '../../content/interpreter.ts';
import { OptionalContent } from '../../content/optionalContent.ts';
import { createInheritedCache } from '../../document/loadedPage.ts';
import { unreadable } from '../../error/unreadable.ts';
import { FONT_CACHE_HELD } from '../../font/boundedFonts.ts';
import { FontCache } from '../../font/fontCache.ts';
import { isType3Text, markBeforeColour, ownSpaceCount, patternMark, PendingType3Text, useOf } from '../paints/paintMark.ts';

/** How the pages are walked: the annotations whose appearances are walked, the interpreter limits of each page, and the CMaps text is split with. */
export interface PageWalkSettings {
  readonly annotations: 'printable' | 'none' | 'all';
  readonly limits: InterpreterLimits;
  readonly cmapProvider: CMapProvider | undefined;
}

/** What the walked pages show of optional content: for each group, by key of object number and generation, the pages that name it and those on which it paints, in ascending order, and the pages with a paint under no group. */
export interface PagesUse {
  readonly named: ReadonlyMap<string, ReadonlyArray<number>>;
  readonly painted: ReadonlyMap<string, ReadonlyArray<number>>;
  readonly unlayered: ReadonlyArray<number>;
  readonly complete: boolean;
  readonly warnings: ReadonlyArray<InspectWarning>;
}

const NO_VALUES: ReadonlyArray<PdfDirectObject> = [];

const addPage = (map: Map<string, Array<number>>, key: string, page: number): void => {
  const pages = map.get(key);
  if (pages === undefined) {
    map.set(key, [page]);
  } else if (pages.at(-1) !== page) {
    pages.push(page);
  }
};

// The optional content one page names and paints under, judged with optional content not applied.
class PageUse {
  readonly named = new Set<string>();
  readonly painted = new Set<string>();
  unlayered = false;
  complete = true;
  // One no procedure follows paints as walkPaints reports it.
  private readonly type3 = new PendingType3Text();
  // Whether the open marked-content sequences name a group, by the interpreter's array of them, which it shares between paints until a sequence opens or closes.
  private readonly markedLayered = new WeakMap<ReadonlyArray<MarkedContent>, boolean>();
  // The lists of groups `groupsOf` gave that are merged into `named` and `painted` already on this page.
  private readonly namedLists = new WeakSet<ReadonlyArray<string>>();
  private readonly paintedLists = new WeakSet<ReadonlyArray<string>>();
  // The pairs of marked-content array and OC chain whose paint is recorded already.
  private readonly recorded = new WeakMap<ReadonlyArray<MarkedContent>, WeakSet<ReadonlyArray<PdfDirectObject>>>();

  private readonly reader: OptionalContent;
  private readonly read: ObjectReader;
  // A value whose groups the reader could not read whole, so that a group it names may be missing from the page fields.
  private readonly unreadable: (label: string) => void;

  constructor(parts: DocumentInternals, reader: OptionalContent, warn: (detail: string, reason: InspectWarning['reason']) => void) {
    this.reader = reader;
    this.unreadable = label => {
      warn(`${label} reads an object that cannot be read, so a group it names may be missed`, undefined);
      this.complete = false;
    };
    this.read = value => {
      try {
        return value?.kind === 'stream' ? value : parts.objects.deref(value);
      } catch (error: unknown) {
        if (!unreadable(error)) {
          throw error;
        }
        warn(`an object cannot be read: ${error.message}`, error.reason);
        this.complete = false;
        return undefined;
      }
    };
  }

  name(value: PdfDirectObject): void {
    this.merge(this.named, this.namedLists, this.reader.groupsOf(value, this.unreadable));
  }

  paint(event: PaintEvent): void {
    if (this.type3.endsAt(event.context.sources.length)) {
      this.flush();
    }
    // ISO 32000-1:2008, 8.5.4: a clipping path paints nothing.
    if (event.kind === 'clip') {
      return;
    }
    // 9.6.5, Table 113: a Type 3 glyph is painted by its procedure, whose paints follow.
    if (isType3Text(event)) {
      this.type3.wait(event);
      return;
    }
    if (this.marks(event)) {
      this.record(event);
    }
  }

  drawn(paint: number): void {
    this.type3.drawn(paint);
  }

  finish(): void {
    this.flush();
  }

  private flush(): void {
    const pending = this.type3.take();
    if (pending !== undefined) {
      const reason = markBeforeColour(pending, 0);
      if (reason === undefined || reason === 'undescribed') {
        this.record(pending);
      }
    }
  }

  // Whether one of the event's own colour spaces leaves a mark, as walkPaints judges it before resolving a colour: a tiling pattern's paint leaves none of its own, since its cell's paints follow, and an empty pattern leaves none.
  private marks(event: PaintEvent): boolean {
    // Images and shadings have colours of their own, never a pattern.
    const ownColours = event.kind === 'image' || event.kind === 'inline-image' || event.kind === 'shading';
    const owners = ownSpaceCount(event);
    for (let owner = 0; owner < owners; owner++) {
      const use = useOf(event, owner);
      const pattern = ownColours || use === undefined || colorSpaceFamily(this.read, use.space) !== 'Pattern' ? undefined : patternMark(this.read, use);
      if (pattern === 'cells') {
        continue;
      }
      const reason = markBeforeColour(event, owner);
      if ((reason === undefined || reason === 'undescribed') && pattern !== 'empty-pattern') {
        return true;
      }
    }
    return false;
  }

  private record(event: PaintEvent): void {
    const chain = event.optionalContentValues ?? NO_VALUES;
    let chains = this.recorded.get(event.markedContent);
    if (chains?.has(chain) === true) {
      return;
    }
    if (chains === undefined) {
      chains = new WeakSet();
      this.recorded.set(event.markedContent, chains);
    }
    chains.add(chain);
    let layered = this.marked(event.markedContent);
    for (const value of chain) {
      layered = this.paints(value) || layered;
    }
    this.unlayered ||= !layered;
  }

  // Merges the groups of the open sequences into `painted`, once for each array of them, and gives whether they name a group.
  private marked(sequences: ReadonlyArray<MarkedContent>): boolean {
    let layered = this.markedLayered.get(sequences);
    if (layered === undefined) {
      layered = false;
      for (const { optionalContentValue } of sequences) {
        layered = this.paints(optionalContentValue) || layered;
      }
      this.markedLayered.set(sequences, layered);
    }
    return layered;
  }

  // Merges the groups of `value` into `painted` and gives whether it names a group, which a list merged already on this page still does.
  private paints(value: PdfDirectObject | undefined): boolean {
    const keys = this.reader.groupsOf(value, this.unreadable);
    this.merge(this.painted, this.paintedLists, keys);
    return keys.length > 0;
  }

  // Adds the groups of `keys` to `target` the first time the page gives that list, and charges them to the reader's entry budget then, so that the sequences and forms that give the list again on the page cost nothing and each page costs its distinct lists' groups.
  private merge(target: Set<string>, merged: WeakSet<ReadonlyArray<string>>, keys: ReadonlyArray<string>): void {
    if (keys.length === 0 || merged.has(keys)) {
      return;
    }
    merged.add(keys);
    this.reader.chargeEntries(keys.length);
    for (const key of keys) {
      target.add(key);
    }
  }
}

/**
 * Walks `pages`, ascending and distinct, with optional content not applied and every form draw walked, recording the optional content values the content reaches and those each paint that leaves a mark is under, which `reader` turns into groups (ISO 32000-1:2008, 8.11.3.2 and 8.11.3.3).
 * The holders take through `holding` when it is given and give everything back before it returns or throws.
 */
export const walkPages = (
  parts: DocumentInternals,
  pages: ReadonlyArray<number>,
  settings: PageWalkSettings,
  holding: HeldBytes | undefined,
  warningsLeft: number,
): PagesUse => {
  const reader = new OptionalContent(parts, 'default', holding?.account('The optional content of the pages'));
  const fonts = new FontCache(parts, settings.cmapProvider, 'whole-call');
  const releaseFonts =
    holding === undefined
      ? undefined
      : fonts.holdIn(
          holding.elastic(
            'The font cache',
            bytes => {
              fonts.dropHeld(bytes);
            },
            'call',
            FONT_CACHE_HELD,
          ),
        );
  const held: Pick<InterpretOptions, 'held' | 'kept'> =
    holding === undefined
      ? {}
      : {
          held: holding.account('The content interpretation'),
          kept: {
            clips: holding.account('The clipping paths', CLIP_PATHS_HELD),
            content: holding.account('The kept content'),
            fonts: holding.account('The dropped fonts kept', HELD_FONTS_HELD),
          },
        };
  const warnings = new PageWarnings('distinct', warningsLeft);
  const inheritance = createInheritedCache();
  const named = new Map<string, Array<number>>();
  const painted = new Map<string, Array<number>>();
  const unlayered: Array<number> = [];
  let complete = true;
  try {
    for (const page of pages) {
      const prefix = `page ${String(page)}: `;
      const use = new PageUse(parts, reader, (detail, reason) => {
        warnings.add('content-unreadable', prefix + detail, 0, reason);
      });
      const result = interpretPage(parts, page, {
        fonts,
        inheritance,
        ...settings.limits,
        ...INSPECTION_KEPT_CONTENT_LIMITS,
        annotations: settings.annotations,
        optionalContent: 'ignore',
        optionalContentRecording: 'record',
        forms: 'every-draw',
        ...held,
        optionalContentNamed: ({ value }) => {
          use.name(value);
        },
        paint: event => {
          use.paint(event);
        },
        drawn: event => {
          use.drawn(event.paint);
        },
        warning: ({ code, detail, reason }) => {
          warnings.add(code, prefix + detail, 0, reason);
        },
      });
      use.finish();
      complete &&= result.complete && use.complete;
      for (const key of use.named) {
        addPage(named, key, page);
      }
      for (const key of use.painted) {
        addPage(painted, key, page);
      }
      if (use.unlayered) {
        unlayered.push(page);
      }
    }
  } finally {
    releaseFonts?.();
    reader.releaseHeld();
  }
  return { named, painted, unlayered, complete, warnings: warnings.result() };
};
