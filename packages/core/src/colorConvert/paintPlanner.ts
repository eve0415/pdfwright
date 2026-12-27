import type { WorkBudget } from '../error/workBudget.ts';
import type { Interpretation, Reach } from './paintGraph.ts';
import type { Conversion, PlannedDo, PlannedForm } from './paintPlan.ts';

import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';

import { looksUpInPage } from './paintGraph.ts';
import { invalid } from './scanContent.ts';

/** What the planner reads of a scan that has found every reach. */
interface PlannedScan {
  readonly reaches: ReadonlyArray<Reach>;
  readonly budget: WorkBudget;
  /** As `PaintScan.footprint` gives it. */
  readonly footprint: (reach: Reach) => number;
  /** The decoded length of the stream with id `id`. */
  readonly lengthOf: (id: string) => number;
  /** As `PaintScan.convertedKeeping` gives it. */
  readonly convertedKeeping: (reach: Reach, keptImages: ReadonlySet<number>) => Conversion | undefined;
}

const NO_OWN_IMAGES: ReadonlyMap<number, string> = new Map();

const sharedCarrier = (): UnsupportedFeatureError =>
  new UnsupportedFeatureError('a pattern, appearance or Type 3 glyph is painted in ways that convert it differently', 'shared-carrier');

/** What `Planner.deep` follows from a reach: the forms its Do operators paint, except those that look their names up in the page's resources, and the patterns it paints with. */
const children = (reach: Reach): Array<Reach> => [
  ...reach.dos.flatMap(({ child }) => (looksUpInPage(child.invocation) ? [] : [child])),
  ...reach.patterns.map(({ child }) => child),
];

/** Decides, from the outputs of the reaches the plan scan found, which converted forms to write and which conversion each carrier keeps. */
export class Planner {
  readonly forms: Array<PlannedForm> = [];
  private readonly scan: PlannedScan;
  private readonly streams = new Map<string, Array<Reach>>();
  private readonly keys = new Map<Reach, number>();
  /** The id of each distinct key text: a key names the conversions its Do operators paint by their ids, so its length is that of its list of Do operators however deep they nest. */
  private readonly keyIds = new Map<string, number>();
  private readonly pinned = new Set<string>();
  private readonly spans = new Map<string, boolean>();
  private readonly groups = new Map<string, Map<number, Reach>>();
  private readonly originals = new Map<string, number>();
  private readonly planned = new Map<string, PlannedForm>();
  private readonly written = new Set<Interpretation>();
  /** As `deep` gives them. */
  private readonly deeps = new Map<Reach, number>();
  private readonly deepIds = new Map<string, number>();
  /** The inline images of each stream, by their place in it, that keep the space they name. */
  private readonly keptImages = new Map<string, Set<number>>();
  /** What the interpretations of those streams write, with how many images they kept then. */
  private readonly keeping = new Map<Interpretation, { readonly kept: number; readonly conversion: Conversion | undefined }>();

  constructor(scan: PlannedScan) {
    this.scan = scan;
    for (const reach of scan.reaches) {
      const list = this.streams.get(reach.invocation.id) ?? [];
      list.push(reach);
      this.streams.set(reach.invocation.id, list);
    }
  }

  get streamReaches(): ReadonlyMap<string, ReadonlyArray<Reach>> {
    return this.streams;
  }

  /** The reaches of a stream that decide its conversion: those that painted content reached, or, for a stream that nothing paints, those of the carriers that name it. */
  relevant(id: string): Array<Reach> {
    const reaches = this.streams.get(id) ?? [];
    const painted = reaches.filter(reach => !reach.invocation.fallback);
    return painted.length > 0 ? painted : reaches;
  }

  isForm(id: string): boolean {
    return (this.streams.get(id) ?? []).some(reach => reach.invocation.kind === 'form');
  }

  /** What the interpretation of `reach` writes, with the images of its stream that keep the space they name as they are. */
  conversion(reach: Reach): Conversion | undefined {
    const { invocation, interpretation } = reach;
    const { output } = interpretation;
    const images = this.keptImages.get(invocation.id);
    if (output === undefined || images === undefined || [...output.ownImages.keys()].every(place => !images.has(place))) {
      return output;
    }
    let known = this.keeping.get(interpretation);
    if (known?.kept !== images.size) {
      known = { kept: images.size, conversion: this.scan.convertedKeeping(reach, new Set(images)) };
      this.keeping.set(interpretation, known);
    }
    return known.conversion;
  }

  /** Whether the conversion of `reach` adds overprint states or image XObjects to its resources. */
  private addsResources(reach: Reach): boolean {
    const conversion = this.conversion(reach);
    return conversion !== undefined && (conversion.overprintAdjustments > 0 || conversion.newInlineImages.length > 0);
  }

  /** The id that two reaches of a stream share exactly when they write the same conversion of it: the output of its interpretation and the conversions of the forms its Do operators paint, and, when its conversion takes its scope's resources with it, the values its content looks up there. */
  key(reach: Reach): number {
    // Do operators nest as deep as content does, so the forms they paint are keyed first from an explicit stack.
    const pending: Array<{ readonly reach: Reach; expanded: boolean }> = [{ reach, expanded: false }];
    while (pending.length > 0) {
      const top = pending.at(-1);
      if (top === undefined) {
        break;
      }
      if (this.keys.has(top.reach)) {
        pending.pop();
        continue;
      }
      if (!top.expanded) {
        top.expanded = true;
        for (const { child } of top.reach.dos) {
          if (!this.keys.has(child)) {
            pending.push({ reach: child, expanded: false });
          }
        }
        continue;
      }
      pending.pop();
      const { invocation, dos } = top.reach;
      const spans = this.pinned.has(invocation.id) && this.spansScopes(invocation.id);
      // A form whose conversion adds overprint states or image XObjects is written with Resources made from one scope for every scope it is painted in, and paints through them the forms of that scope, so those are told apart by their conversions alone; any other form may keep looking its names up in each scope.
      const written = spans && this.addsResources(top.reach);
      // A form without Resources of its own that is given none looks each name up where it is painted, and a form painted there that took no copy keeps its original, which a form given none can only name, so the forms its Do operators paint tell its conversions nothing apart, whichever forms they are.
      const looksUp = !invocation.ownResources && !this.pinned.has(invocation.id);
      const children = looksUp
        ? ''
        : dos
            .map(({ child }) => {
              const key = String(this.keys.get(child) ?? -1);
              return written ? key : `${child.invocation.id}:${key}`;
            })
            .join(',');
      const pin = spans ? String(this.scan.footprint(top.reach)) : '';
      const text = `${String(this.conversion(top.reach)?.id ?? -1)}|${children}|${pin}`;
      let id = this.keyIds.get(text);
      if (id === undefined) {
        id = this.keyIds.size;
        this.keyIds.set(text, id);
      }
      this.keys.set(top.reach, id);
    }
    return this.keys.get(reach) ?? -1;
  }

  /** The reaches of each distinct conversion of stream `id`, first reached first. */
  private groupsOf(id: string): Map<number, Reach> {
    let groups = this.groups.get(id);
    if (groups === undefined) {
      groups = new Map();
      for (const reach of this.relevant(id)) {
        const key = this.key(reach);
        if (!groups.has(key)) {
          groups.set(key, reach);
        }
      }
      this.groups.set(id, groups);
    }
    return groups;
  }

  /** Decides which conversion each stream keeps, refusing a form that needs more than one where it cannot have copies, as `carrier` refuses a pattern, appearance or glyph. */
  plan(): void {
    let conflicts = this.decide();
    while (conflicts.length > 0 && this.keepNames(conflicts)) {
      // Every reach is keyed again.
      this.scan.budget.charge(this.scan.reaches.length);
      conflicts = this.decide();
    }
    if (conflicts.some(([reach]) => reach !== undefined && this.isForm(reach.invocation.id))) {
      throw sharedCarrier();
    }
  }

  /**
   * Has inline images keep the space they name, which the passes over the resources convert as a definition, in the streams of `conflicts` and of the forms and patterns that those paint: the images that the places which paint a stream convert differently, or when there are none every image, so that a document in which no other colour needs two conversions of one stream is not refused.
   * Whether any image keeps its space that did not before.
   */
  private keepNames(conflicts: ReadonlyArray<ReadonlyArray<Reach>>): boolean {
    const streams = new Set<string>();
    const found = new Set(conflicts.flat());
    // A set iterates over what is added to it on the way.
    for (const reach of found) {
      streams.add(reach.invocation.id);
      for (const { child } of [...reach.dos, ...reach.patterns]) {
        found.add(child);
      }
    }
    for (const every of [false, true]) {
      let changed = false;
      for (const id of streams) {
        const [first, ...others] = this.relevant(id).map(reach => this.conversion(reach)?.ownImages ?? NO_OWN_IMAGES);
        const places = new Set([first, ...others].flatMap(images => [...(images?.keys() ?? [])]));
        const kept = this.keptImages.get(id) ?? new Set();
        for (const place of places) {
          if (every || others.some(images => images.get(place) !== first?.get(place))) {
            kept.add(place);
            changed = true;
          }
        }
        if (kept.size > 0) {
          this.keptImages.set(id, kept);
        }
      }
      if (changed) {
        return true;
      }
    }
    return false;
  }

  /** Decides which forms take Resources of their own and which conversion each original keeps, and gives the reaches of each stream that must share one conversion and do not: of the forms or, where all of those do, of the patterns, appearances and glyphs. */
  private decide(): ReadonlyArray<ReadonlyArray<Reach>> {
    this.pinned.clear();
    this.originals.clear();
    this.deeps.clear();
    const forms = [...this.streams.keys()].filter(id => this.isForm(id));
    // A form without Resources that writes Resources of its own takes those of the scope it was converted in, so scopes that hold different values for the names it looks up get copies of their own; it writes them when it adds overprint states or image XObjects, or names a form that has more than one copy.
    // Each pass after the first follows one that pinned a form; a third pass or later follows pins that other pins caused, and keys every reach again, which is charged.
    for (let changed = true, pass = 0; changed; pass++) {
      changed = false;
      if (pass > 1) {
        this.scan.budget.charge(this.scan.reaches.length);
      }
      this.keys.clear();
      this.groups.clear();
      for (const id of forms) {
        const reaches = this.relevant(id);
        if (this.pinned.has(id) || reaches.some(reach => reach.invocation.ownResources)) {
          continue;
        }
        const pin = reaches.some(reach => this.addsResources(reach) || reach.dos.some(({ child }) => this.groupsOf(child.invocation.id).size > 1));
        if (pin) {
          this.pinned.add(id);
          changed = true;
        }
      }
    }
    const fixed = new Map<string, Array<Reach>>();
    // Whether a stream's Do operators can name a copy is decided once for the stream, from all its reaches.
    for (const [id, reaches] of this.streams) {
      if (reaches[0]?.invocation.kind === 'page' || this.isForm(id) || this.renamable(id)) {
        continue;
      }
      for (const carrier of reaches) {
        for (const { child } of carrier.invocation.fallback ? [] : carrier.dos) {
          const list = fixed.get(child.invocation.id) ?? [];
          list.push(child);
          fixed.set(child.invocation.id, list);
        }
      }
    }
    const conflicts = forms.flatMap(id => {
      const required = this.chooseOriginal(id, fixed.get(id) ?? []);
      return required.length === 0 ? [] : [required];
    });
    if (conflicts.length > 0) {
      return conflicts;
    }
    return [...this.streams].flatMap(([id, [reach]]) =>
      reach === undefined || reach.invocation.kind === 'page' || this.isForm(id) || !this.disagrees(id) ? [] : [this.relevant(id)],
    );
  }

  /**
   * Whether the Do operators of the pattern or appearance `id` can name a copy of a form: a glyph's cannot, and neither can those of a carrier without Resources of its own that content paints in resource dictionaries that hold different values for the names it looks up, because the Resources written for it from one of them would change what it paints in the others.
   * ISO 32000-1:2008, Table 112: a glyph looks its names up in its font's or its page's resources, never in a dictionary of its own.
   */
  renamable(id: string): boolean {
    const reaches = this.relevant(id);
    const [first] = reaches;
    if (first === undefined || first.invocation.kind === 'glyph') {
      return false;
    }
    // Content that paints no form has no Do operator to rename, so its scopes are not compared for it.
    return reaches.every(reach => reach.dos.length === 0) || this.takesResources(id);
  }

  /** Whether the reaches of stream `id` that decide its conversion look its names up in more than one resource dictionary, which a stream with Resources of its own never does. */
  private spansScopes(id: string): boolean {
    let spans = this.spans.get(id);
    if (spans === undefined) {
      const reaches = this.relevant(id);
      const [first] = reaches;
      spans = first !== undefined && reaches.some(reach => reach.invocation.scope.uid !== first.invocation.scope.uid);
      this.spans.set(id, spans);
    }
    return spans;
  }

  /** Whether Resources written for stream `id` from the scope of one of its reaches serve every reach: its reaches share one resource dictionary, or they find equal values for every name it looks up. */
  private takesResources(id: string): boolean {
    const [first, ...others] = this.relevant(id);
    if (first === undefined || !this.spansScopes(id)) {
      return true;
    }
    const footprint = this.scan.footprint(first);
    return others.every(reach => this.scan.footprint(reach) === footprint);
  }

  /**
   * Chooses the conversion that the original of form `id` keeps, or gives the reaches that need it when those convert it differently.
   * A Do operator that cannot name a copy, as those of `fixed` cannot, needs the original of the form it names, and an annotation, a Pattern category or CharProcs names its appearance, pattern or glyph by the original object, so those uses keep the original.
   */
  private chooseOriginal(id: string, fixed: ReadonlyArray<Reach>): ReadonlyArray<Reach> {
    const reaches = [...fixed, ...this.relevant(id).filter(({ invocation }) => invocation.kind !== 'form')];
    const required = new Set(reaches.map(reach => this.key(reach)));
    if (required.size > 1) {
      return reaches;
    }
    const [original] = required.size === 0 ? this.groupsOf(id).keys() : required;
    if (original !== undefined) {
      this.originals.set(id, original);
    }
    return [];
  }

  /** The planned form `reach` converts to, planned after the forms its Do operators paint. */
  formOf(reach: Reach): PlannedForm {
    const pending: Array<{ readonly reach: Reach; expanded: boolean }> = [{ reach, expanded: false }];
    let result: PlannedForm | undefined;
    while (pending.length > 0) {
      const top = pending.at(-1);
      if (top === undefined) {
        break;
      }
      const id = `${top.reach.invocation.id}\u0001${String(this.key(top.reach))}`;
      const known = this.planned.get(id);
      if (known !== undefined) {
        pending.pop();
        result = known;
        continue;
      }
      if (!top.expanded) {
        top.expanded = true;
        for (const { child } of top.reach.dos) {
          pending.push({ reach: child, expanded: false });
        }
        continue;
      }
      pending.pop();
      result = this.create(top.reach);
      this.planned.set(id, result);
    }
    if (result === undefined) {
      return invalid('planned form is missing');
    }
    return result;
  }

  private create(reach: Reach): PlannedForm {
    const { invocation, interpretation } = reach;
    const key = this.key(reach);
    const representative = this.groupsOf(invocation.id).get(key) ?? reach;
    const { reference, stream } = invocation;
    const output = this.conversion(reach);
    if (reference === undefined || stream === undefined || output === undefined) {
      return invalid('planned form has no content');
    }
    const repeated = this.written.has(interpretation);
    this.written.add(interpretation);
    const form: PlannedForm = {
      reference,
      stream,
      resources: representative.invocation.scope.entries,
      scope: representative.invocation.scope.uid,
      page: invocation.page.scope.entries,
      start: interpretation.start,
      output,
      dos: this.dosOf(representative),
      clone: key !== this.originals.get(invocation.id),
      decodedLength: this.scan.lengthOf(invocation.id),
      repeated,
    };
    this.forms.push(form);
    return form;
  }

  /** The Do operators of `reach` and the planned forms they paint, which are planned already. */
  dosOf(reach: Reach): Array<PlannedDo> {
    return reach.dos.map(({ use, child }) => {
      const form = this.planned.get(`${child.invocation.id}\u0001${String(this.key(child))}`) ?? this.formOf(child);
      return { use, form };
    });
  }

  /** The reach whose conversion a pattern, appearance or glyph stream keeps, refusing one that painted content converts in more than one way. */
  carrier(id: string): Reach | undefined {
    if (this.disagrees(id)) {
      throw sharedCarrier();
    }
    return this.relevant(id)[0];
  }

  /** Whether painted content converts the pattern, appearance or glyph stream `id` in more than one way. */
  private disagrees(id: string): boolean {
    const reaches = this.relevant(id);
    const [first] = reaches;
    if (first === undefined || first.invocation.fallback) {
      return false;
    }
    // Overprint states and image XObjects that conversion adds are written into Resources of the carrier's own, made from the scope of the reach it keeps, and so is a Do renamed to name a copy.
    const writesResources = this.addsResources(first);
    const carrier = first.invocation.kind !== 'glyph';
    if (carrier && writesResources && !this.takesResources(id)) {
      return true;
    }
    const renamed = this.renamable(id) && first.dos.some(({ child }) => this.copied(child));
    // Through such Resources every reach paints the forms and patterns of the first reach's scope, which must then paint what its own would.
    const written = carrier && !first.invocation.ownResources && this.spansScopes(id) && (writesResources || renamed);
    return new Set(reaches.map(reach => (written ? String(this.deep(reach)) : this.carrierKey(reach)))).size > 1;
  }

  /** Whether a Do operator that reaches `child` paints a copy of the form, which takes a new name. */
  private copied(child: Reach): boolean {
    return this.key(child) !== this.originals.get(child.invocation.id);
  }

  /**
   * A small integer that two reaches share when everything their content paints is written alike: the output of their interpretation, the conversion of each form their Do operators paint, by its key, and what each coloured tiling pattern they paint with, by the name that selects it, writes, down to what those paint in turn.
   * A form without Resources of its own stands for its key alone, as it looks its names up in the page's resources whatever Resources the content that paints it is given, and a form that one of them needs a copy of makes it take Resources and a copy of its own, which its key shows.
   * A reach whose content paints content that paints it again stands for its place in the scan where that content meets it, which only it shares.
   */
  private deep(root: Reach): number {
    const pending: Array<{ readonly reach: Reach; expanded: boolean }> = [{ reach: root, expanded: false }];
    const active = new Set<Reach>();
    while (pending.length > 0) {
      const top = pending.at(-1);
      if (top === undefined) {
        break;
      }
      if (this.deeps.has(top.reach)) {
        pending.pop();
        continue;
      }
      if (!top.expanded) {
        top.expanded = true;
        active.add(top.reach);
        for (const child of children(top.reach)) {
          if (!this.deeps.has(child) && !active.has(child)) {
            pending.push({ reach: child, expanded: false });
          }
        }
        continue;
      }
      pending.pop();
      active.delete(top.reach);
      const token = (reach: Reach): string => String(this.deeps.get(reach) ?? `@${String(reach.index)}`);
      const dos = top.reach.dos.map(({ child }) => (looksUpInPage(child.invocation) ? String(this.key(child)) : `${String(this.key(child))}:${token(child)}`));
      const patterns = top.reach.patterns.map(({ name, child }) => `${name}=${token(child)}`).toSorted();
      const text = `${String(this.conversion(top.reach)?.id ?? -1)}|${dos.join(',')}|${patterns.join(',')}`;
      let id = this.deepIds.get(text);
      if (id === undefined) {
        id = this.deepIds.size;
        this.deepIds.set(text, id);
      }
      this.deeps.set(top.reach, id);
    }
    return this.deeps.get(root) ?? -1;
  }

  /**
   * The text that two reaches of a pattern, appearance or glyph share exactly when the one conversion written for it serves both: its output, and each Do operator, by its place in the content, whose name resolves there to a form that needs a copy, with that copy.
   * The name resolves in the reach's own resource dictionary, so reaches painted in different dictionaries can resolve it to different forms, or to none; a name that resolves to a form that keeps its original, or to nothing, keeps its name, whichever form that is.
   */
  private carrierKey(reach: Reach): string {
    const copies = reach.dos.flatMap(({ use, child }) => {
      const key = this.key(child);
      return key === this.originals.get(child.invocation.id) ? [] : [`${String(use.start)}:${child.invocation.id}:${String(key)}`];
    });
    return `${String(this.conversion(reach)?.id ?? -1)}|${copies.join(',')}`;
  }
}
