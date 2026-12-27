import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { Read, StreamReads } from './contentReads.ts';
import type { GlyphStencils, StencilPaint } from './glyphStencils.ts';
import type { Invocation, Start } from './paintGraph.ts';
import type { RewriteColorOptions, StartText, StartUse } from './rewriteContent.ts';
import type { ScanScopes } from './scanScopes.ts';
import type { ShownFonts } from './shownFonts.ts';
import type { Paints, Shape } from './type3Glyphs.ts';

import { hexText } from '../bytes/hexText.ts';
import { referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';

import { takesDocumentIntent } from './conversionIntent.ts';
import { stateFont } from './nameReads.ts';
import { childOf, looksUpInPage, NO_PAINT, PAGE_START } from './paintGraph.ts';
import { contentUses, DEFAULT_STATE } from './rewriteContent.ts';
import { invalid } from './scanContent.ts';
import { paintsText } from './shownFonts.ts';
import { drawnKind } from './type3Glyphs.ts';

const XOBJECT = pdfName('XObject').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const RESOURCES = pdfName('Resources').bytes;
const RENDERING_INTENT = pdfName('RI').bytes;

/** The rendering intents under which content paints with the fill and with the stroke colour it starts with, undefined for the intent it starts with. */
interface PaintIntents {
  readonly fill: ReadonlySet<RenderingIntent | undefined>;
  readonly stroke: ReadonlySet<RenderingIntent | undefined>;
  /** Whether a form that it draws or a glyph that it shows looks names up in the resources of the page, which another page can give other values. */
  readonly readsPage: boolean;
}

/** A form or glyph whose uses of the colours it starts with `StartIntents` is following. */
interface IntentNode {
  readonly invocation: Invocation;
  /** The use that the content below it on the stack makes of it. */
  readonly use: StartUse | undefined;
  readonly uses: ReadonlyArray<StartUse>;
  /** The XObject category that the names it draws are looked up in. */
  readonly objects: PdfDictionaryEntries | undefined;
  next: number;
  /** The forms that its uses before `next` draw and the glyphs that they show, still to be followed. */
  readonly drawn: Array<{ readonly use: StartUse; readonly invocation: Invocation }>;
  readonly intents: { readonly fill: Set<RenderingIntent | undefined>; readonly stroke: Set<RenderingIntent | undefined> };
  readsPage: boolean;
}

/** What content that paints with both colours under no intent of its own makes of them. */
const OWN_INTENT: PaintIntents = { fill: new Set([undefined]), stroke: new Set([undefined]), readsPage: false };

/** `found` for a glyph, which keeps the colours it starts with as they are where the text is shown, whatever intent it selects. */
const inOneIntent = ({ fill, stroke, readsPage }: PaintIntents): PaintIntents => ({
  fill: fill.size === 0 ? fill : OWN_INTENT.fill,
  stroke: stroke.size === 0 ? stroke : OWN_INTENT.stroke,
  readsPage,
});

/** Gives `node` the intents that `found` tells what its use `use` draws paints with, which starts with the intent in force there. */
const joinIntents = (node: IntentNode | undefined, use: StartUse | undefined, found: PaintIntents): void => {
  if (node === undefined || use === undefined) {
    return;
  }
  node.readsPage ||= found.readsPage;
  for (const channel of ['fill', 'stroke'] as const) {
    for (const intent of use[channel] ? found[channel] : []) {
      node.intents[channel].add(intent ?? use.intent);
    }
  }
};

/** Gives `node` what its use `use` paints itself, of which `paints` tells whether it takes the fill and the stroke colour. */
const joinPaints = (node: IntentNode, use: StartUse, paints: Paints): void => {
  joinIntents(node, { ...use, fill: use.fill && paints.fill, stroke: use.stroke && paints.stroke }, OWN_INTENT);
};

// A form without Resources that nothing paints looks its names up in the content that draws it, and one that is painted in the page's resources; what text paints that a form or glyph shows before it selects a rendering mode and font depends on those it starts with.
const intentsKey = ({ kind, id, scope, fallback, start }: Invocation): string =>
  `${id}|${kind === 'glyph' ? 'glyph' : ''}|${String(scope.uid)}|${fallback ? 'fallback' : ''}|${String(start.state.textRenderMode)}|${String(start.font.uid)}`;

/** What the scan found by reading a stream, of which a small integer tells the stream and the way it is read. */
interface StartFacts extends Pick<StreamReads, 'selectsIntent' | 'startUses'> {
  readonly id: number;
  readonly reads: ReadonlyArray<Read>;
}

/** What finding intents reads of the scan. */
interface IntentScan<Facts extends StartFacts> {
  readonly document: LoadedDocument;
  readonly options: RewriteColorOptions;
  readonly scopes: ScanScopes;
  readonly stencils: GlyphStencils;
  readonly fonts: ShownFonts;
  /** The glyph procedures that do not start with d0, by `referenceKey`, with what their shapes paint. */
  readonly shapes: ReadonlyMap<string, Shape>;
  /** What reading the stream of an invocation tells, or undefined for a glyph procedure that `shapes` then holds. */
  readonly factsOf: (invocation: Invocation) => Facts | undefined;
  /** The content of an invocation, which is decoded again where the scan converted it. */
  readonly contentOf: (invocation: Invocation, facts: Facts) => StreamBytes;
  /** As `PaintScan.shownText` gives it. */
  readonly shownText: (
    invocation: Invocation,
    codes: Uint8Array,
    start: Start,
  ) => { readonly paints: StencilPaint; readonly glyphs: ReadonlyArray<Invocation> };
}

/** The rendering intents under which content paints with the colours it starts with, which decide whether a form is converted again for them. */
export class StartIntents<Facts extends StartFacts> {
  private readonly scan: IntentScan<Facts>;
  /** What `intentsOf` found for each form in each scope, by `intentsKey`, and also by the page's scope where a form it draws looks its names up there. */
  private readonly found = new Map<string, PaintIntents>();
  /** The uses that content which selects rendering intents, or fonts by a graphics state, makes of the colours it starts with, by its facts and what its graphics states select. */
  private readonly selecting = new Map<string, ReadonlyArray<StartUse>>();

  constructor(scan: IntentScan<Facts>) {
    this.scan = scan;
  }

  /** Which of the converted colours that `invocation` starts with its content, or a form that it draws, paints with under another rendering intent than the one it starts with, and so converts again. */
  convertedAgain(invocation: Invocation): Paints {
    const { state } = invocation.start;
    if (!takesDocumentIntent(this.scan.options) || (state.fillColor === undefined && state.strokeColor === undefined)) {
      return NO_PAINT;
    }
    const { fill, stroke } = this.intentsOf(invocation);
    const changes = (intents: ReadonlySet<RenderingIntent | undefined>): boolean =>
      [...intents].some(intent => intent !== undefined && intent !== state.intent);
    return { fill: state.fillColor !== undefined && changes(fill), stroke: state.strokeColor !== undefined && changes(stroke) };
  }

  /** What a Do operator of `invocation` draws with the colours in force there by a name for `reference` where the text state is `text`: a form, as an invocation from which only its content and text state are read, an image mask, or nothing. */
  private drawnObject(invocation: Invocation, reference: PdfDirectObject | undefined, text: StartText): Invocation | 'mask' | undefined {
    const { scopes } = this.scan;
    const stream = scopes.lookUp(reference);
    const kind = drawnKind(value => scopes.lookUp(value), stream);
    if (reference?.kind !== 'reference' || stream?.kind !== 'stream' || kind !== 'form') {
      return reference?.kind === 'reference' && kind === 'mask' ? 'mask' : undefined;
    }
    const own = scopes.resourcesScope(stream.dictionary.get(RESOURCES), referenceKey(reference));
    const painted = { reference, stream, scope: own ?? (invocation.fallback ? invocation.scope : invocation.page.scope), ownResources: own !== undefined };
    return childOf(invocation, { kind: 'form', ...painted, start: this.startingText(invocation, text), owner: PAGE_START });
  }

  /** The start of what `invocation` draws or shows where the text state is `text`, of which only the text state is read. */
  private startingText({ start, scope }: Invocation, { mode, font }: StartText): Start {
    return {
      ...PAGE_START,
      state: { ...DEFAULT_STATE, textRenderMode: mode === 'started' ? start.state.textRenderMode : mode },
      font: font === 'started' ? start.font : this.scan.fonts.selected(scope, font),
    };
  }

  /** The uses that the content of `invocation` makes of the colours it starts with, read once for each set of intents and fonts that its graphics states select. */
  private startUses(invocation: Invocation, facts: Facts): ReadonlyArray<StartUse> {
    const { document, options, scopes } = this.scan;
    const lookUp = (value: PdfDirectObject | undefined): PdfObject | undefined => scopes.lookUp(value);
    const category = scopes.dictionary(invocation.scope.entries.get(EXT_G_STATE));
    const states = facts.reads.flatMap(read => (read.kind === 'state' ? [scopes.dictionary(category?.get(read.name))] : []));
    const intents = states.map(state => lookUp(state?.get(RENDERING_INTENT)));
    const fonts = states.map(state => stateFont(lookUp, state));
    if (facts.startUses.length === 0 || (!facts.selectsIntent && intents.every(intent => intent?.kind !== 'name') && fonts.every(font => font === undefined))) {
      return facts.startUses;
    }
    const key = `${String(facts.id)}|${intents.map(intent => (intent?.kind === 'name' ? hexText(intent.bytes) : '')).join(',')}|${fonts.map(font => font ?? '-').join(',')}`;
    let uses = this.selecting.get(key);
    if (uses === undefined) {
      uses = contentUses(document, this.scan.contentOf(invocation, facts), { resources: invocation.scope.entries, options, lookUp }).startUses;
      this.selecting.set(key, uses);
    }
    return uses;
  }

  /** What was found for `invocation` before, for every page or, where a form it draws or a glyph it shows looks its names up in the page's resources, for this one. */
  private known(invocation: Invocation): PaintIntents | undefined {
    const key = intentsKey(invocation);
    return this.found.get(key) ?? this.found.get(`${key}|${String(invocation.page.scope.uid)}`);
  }

  /** Joins to `node` what its use `use` paints itself, and keeps the forms that it draws or the glyphs that it shows to be followed. */
  private follow(node: IntentNode, use: StartUse): void {
    const { invocation } = node;
    if (use.drawn !== undefined) {
      const object = this.drawnObject(invocation, node.objects?.get(use.drawn), use.text);
      if (object === 'mask') {
        joinPaints(node, use, { fill: true, stroke: false });
      } else if (object !== undefined) {
        node.readsPage ||= looksUpInPage(object);
        node.drawn.push({ use, invocation: object });
      }
      return;
    }
    if (use.codes === undefined) {
      joinIntents(node, use, OWN_INTENT);
      return;
    }
    const start = this.startingText(invocation, use.text);
    if (!paintsText(start.state.textRenderMode, use.codes)) {
      return;
    }
    const { paints, glyphs } = this.scan.shownText(invocation, use.codes, start);
    joinPaints(node, use, paints);
    node.readsPage ||= paints.readsPage || glyphs.some(({ ownResources }) => !ownResources);
    for (const glyph of glyphs) {
      node.drawn.push({ use, invocation: glyph });
    }
  }

  /**
   * The rendering intents under which the content of `root` and of the forms it draws at any depth paint with the fill and with the stroke colour that `root` starts with, text as its rendering mode, or in a Type 3 font its glyphs, paint.
   * What a pattern or glyph that it paints with selects does not count, as those keep the colours they start with.
   */
  private intentsOf(root: Invocation): PaintIntents {
    const { scopes, shapes, stencils } = this.scan;
    // Forms nest as deep as content does, so they are followed from an explicit stack, which holds the contents that draw one another down to the one reached.
    const stack: Array<IntentNode> = [];
    const active = new Set<string>();
    const enter = (invocation: Invocation, use: StartUse | undefined, uses: ReadonlyArray<StartUse>): void => {
      active.add(invocation.id);
      stack.push({
        invocation,
        use,
        uses,
        objects: scopes.dictionary(invocation.scope.entries.get(XOBJECT)),
        next: 0,
        drawn: [],
        intents: { fill: new Set(), stroke: new Set() },
        readsPage: false,
      });
    };
    let found = this.known(root);
    if (found === undefined) {
      const facts = this.scan.factsOf(root);
      enter(root, undefined, facts === undefined ? [] : this.startUses(root, facts));
    }
    for (let node = stack.at(-1); node !== undefined; node = stack.at(-1)) {
      const drawn = node.drawn.pop();
      if (drawn !== undefined) {
        const { invocation, use } = drawn;
        // Content that paints itself is not found yet, so it counts as painting with both colours.
        const known = active.has(invocation.id) ? OWN_INTENT : this.known(invocation);
        const facts = known === undefined ? this.scan.factsOf(invocation) : undefined;
        const shape = known === undefined && facts === undefined ? shapes.get(invocation.id) : undefined;
        if (facts !== undefined) {
          enter(invocation, use, this.startUses(invocation, facts));
        } else if (shape === undefined) {
          joinIntents(node, use, known ?? OWN_INTENT);
        } else {
          const paints = stencils.shapePaint(invocation.id, shape, invocation.scope, invocation.page.scope);
          joinPaints(node, use, paints);
          node.readsPage ||= paints.readsPage;
        }
        continue;
      }
      const use = node.uses[node.next];
      if (use === undefined) {
        stack.pop();
        active.delete(node.invocation.id);
        found = { ...node.intents, readsPage: node.readsPage };
        if (node.invocation.kind === 'glyph') {
          found = inOneIntent(found);
        }
        const { scope, page } = node.invocation;
        const key = intentsKey(node.invocation);
        this.found.set(node.readsPage && scope.uid !== page.scope.uid ? `${key}|${String(page.scope.uid)}` : key, found);
        joinIntents(stack.at(-1), node.use, found);
        continue;
      }
      node.next++;
      this.follow(node, use);
    }
    return found ?? invalid('intents of a form are missing');
  }
}
