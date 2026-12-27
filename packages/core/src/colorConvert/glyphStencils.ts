import type { DocumentInternals } from '../document/documentInternals.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { Scope } from './paintGraph.ts';
import type { ScanScopes } from './scanScopes.ts';
import type { Paints, Shape } from './type3Glyphs.ts';

import { nameEquals, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';

import { BOTH_PAINT } from './paintGraph.ts';
import { decoded } from './scanContent.ts';
import { shapeOf } from './type3Glyphs.ts';

const XOBJECT = pdfName('XObject').bytes;
const RESOURCES = pdfName('Resources').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const IMAGE_MASK = pdfName('ImageMask').bytes;

/** What a d1 glyph paints with the colours of the text that shows it, and whether it looks a name up in the resources of the page. */
export interface StencilPaint extends Paints {
  readonly readsPage: boolean;
}

const BOTH_STENCIL: StencilPaint = { ...BOTH_PAINT, readsPage: false };

/** What `stencil` finds: what a d1 glyph paints, and whether a form it paints looks a name up in the resources of the page. */
interface Stencil {
  readonly paint: StencilPaint;
  readonly nested: boolean;
}

/** A d1 glyph, or a form that it paints, whose names `stencil` is resolving: `below` tells whether a form it paints looks a name up in the resources of the page. */
interface StencilNode {
  readonly id: string | undefined;
  readonly names: ReadonlyArray<Uint8Array>;
  readonly forms: PdfDictionaryEntries | undefined;
  next: number;
  fill: boolean;
  stroke: boolean;
  readonly readsPage: boolean;
  below: boolean;
}

const addStencil = (node: StencilNode, paint: StencilPaint): void => {
  node.fill ||= paint.fill;
  node.stroke ||= paint.stroke;
  node.below ||= paint.readsPage;
};

const stencilPaint = (node: StencilNode): StencilPaint => ({ fill: node.fill, stroke: node.stroke, readsPage: node.readsPage || node.below });

/** Whether what a d1 glyph paints, as `paint` gives it, in content with scope `content` on a page with resources `page` can differ between pages: it looks a name up in the page's resources, which are not the content's own. */
export const pageStencil = (paint: StencilPaint, page: Scope, content: Scope): boolean => paint.readsPage && page.uid !== content.uid;

/** What the d1 glyphs that text shows paint with the colours of the text, through the image masks and forms they paint. */
export class GlyphStencils {
  private readonly scopes: ScanScopes;
  private readonly internals: DocumentInternals;
  private readonly budget: WorkBudget;
  /** What each glyph procedure that does not start with d0 paints in each XObject category its Do operators look their names up in, by `referenceKey` and category, and also by the page's category when a form it paints looks a name up there. */
  private readonly shapePaints = new Map<string, StencilPaint>();
  /** The procedures whose Do operators have looked their names up in some XObject category. */
  private readonly shapesResolved = new Set<string>();
  /** The shape of each form that a d1 glyph paints, by `referenceKey`, or undefined for one that cannot be read. */
  private readonly formShapes = new Map<string, Shape | undefined>();
  /** What each such form paints with the colours of the text, by `referenceKey`, and also by the page's XObject category when it looks a name up there. */
  private readonly formPaints = new Map<string, StencilPaint>();
  /** The forms whose names `stencil` has looked up. */
  private readonly formsResolved = new Set<string>();

  constructor(scopes: ScanScopes, internals: DocumentInternals, budget: WorkBudget) {
    this.scopes = scopes;
    this.internals = internals;
    this.budget = budget;
  }

  /**
   * What the shape of d1 glyph `id` paints with the colours of the text that shows it when its names resolve in `scope` and those of the forms it paints without Resources of their own in `page`, the resources of the page, as `stencil` finds, and whether it looks a name up in `page`.
   * It is found once for each XObject category of `scope` and, when a form it paints looks a name up in `page`, of `page`; finding it again in a further category costs a step for each name that the glyph and each form it paints again look up.
   */
  shapePaint(id: string, shape: Shape, scope: Scope, page: Scope): StencilPaint {
    if (shape.names.length === 0) {
      return { ...shape.paints, readsPage: false };
    }
    const key = `${id}|${this.scopes.categoryId(scope, XOBJECT)}`;
    const pageKey = `${key}|${this.scopes.categoryId(page, XOBJECT)}`;
    const known = this.shapePaints.get(key) ?? this.shapePaints.get(pageKey);
    if (known !== undefined) {
      return known;
    }
    if (this.shapesResolved.has(id)) {
      this.budget.charge(shape.names.length);
    }
    this.shapesResolved.add(id);
    const { paint, nested } = this.stencil(shape, scope, page);
    this.shapePaints.set(nested ? pageKey : key, paint);
    return paint;
  }

  /**
   * What the XObjects that d1 glyph shape `shape` paints, named in `scope`, paint with the colours of the text that shows it, followed with an explicit stack: an image mask paints with the nonstroking colour, an image with colours of its own (ISO 32000-1:2008, 8.9.6.2), a form as its own paths, image masks and text do and as the XObjects its Do operators paint, named in its own Resources or, without them, in `page` (7.8.3), and anything else, a form that cannot be read and a form that paints itself through its Do operators with both colours.
   * Each form is found once for the scan, or once for each XObject category of `page` when it looks a name up there; `nested` tells whether a form did.
   */
  private stencil(shape: Shape, scope: Scope, page: Scope): Stencil {
    const pageCategory = this.scopes.categoryId(page, XOBJECT);
    const pageForms = this.scopes.dictionary(page.entries.get(XOBJECT));
    const root: StencilNode = {
      id: undefined,
      names: shape.names,
      forms: this.scopes.dictionary(scope.entries.get(XOBJECT)),
      next: 0,
      ...shape.paints,
      readsPage: scope.page,
      below: false,
    };
    const stack = [root];
    const active = new Set<string>();
    for (let node = stack.at(-1); node !== undefined; node = stack.at(-1)) {
      const name = node.names[node.next];
      if (name === undefined) {
        stack.pop();
        const parent = stack.at(-1);
        if (node.id === undefined || parent === undefined) {
          continue;
        }
        const paint = stencilPaint(node);
        active.delete(node.id);
        this.formPaints.set(paint.readsPage ? `${node.id}|${pageCategory}` : node.id, paint);
        addStencil(parent, paint);
        continue;
      }
      node.next++;
      const value = node.forms?.get(name);
      const stream = this.scopes.lookUp(value);
      const entries = stream?.kind === 'stream' ? stream.dictionary : undefined;
      const subtype = this.scopes.lookUp(entries?.get(SUBTYPE));
      if (nameEquals(subtype, 'Image')) {
        const mask = this.scopes.lookUp(entries?.get(IMAGE_MASK));
        node.fill ||= mask?.kind === 'boolean' && mask.value;
        continue;
      }
      if (stream?.kind !== 'stream' || value?.kind !== 'reference' || !nameEquals(subtype, 'Form')) {
        addStencil(node, BOTH_STENCIL);
        continue;
      }
      const id = referenceKey(value);
      const known = this.formPaints.get(id) ?? this.formPaints.get(`${id}|${pageCategory}`);
      const form = known === undefined && !active.has(id) ? this.formShape(id, stream) : undefined;
      if (form === undefined) {
        addStencil(node, known ?? BOTH_STENCIL);
        continue;
      }
      if (this.formsResolved.has(id)) {
        this.budget.charge(form.names.length);
      }
      this.formsResolved.add(id);
      const own = this.scopes.dictionary(stream.dictionary.get(RESOURCES));
      active.add(id);
      stack.push({
        id,
        names: form.names,
        forms: own === undefined ? pageForms : this.scopes.dictionary(own.get(XOBJECT)),
        next: 0,
        ...form.paints,
        readsPage: own === undefined && form.names.length > 0,
        below: false,
      });
    }
    return { paint: stencilPaint(root), nested: root.below };
  }

  /** The shape of form `id`, which a d1 glyph paints, read once for the scan, or undefined when it cannot be read. */
  private formShape(id: string, stream: PdfStream): Shape | undefined {
    if (!this.formShapes.has(id)) {
      const bytes = decoded(this.internals, stream, value => this.scopes.lookUp(value));
      this.formShapes.set(id, typeof bytes === 'string' ? undefined : shapeOf(bytes, this.internals.maxNesting));
    }
    return this.formShapes.get(id);
  }
}
