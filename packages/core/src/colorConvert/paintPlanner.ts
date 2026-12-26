import type { WorkBudget } from '../error/workBudget.ts';
import type { Interpretation, Reach } from './paintGraph.ts';
import type { PlannedDo, PlannedForm } from './paintPlan.ts';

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
}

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
      const { invocation, interpretation, dos } = top.reach;
      const spans = this.pinned.has(invocation.id) && this.spansScopes(invocation.id);
      const output = interpretation.output;
      // A form whose conversion adds overprint states or image XObjects is written with Resources made from one scope for every scope it is painted in, and paints through them the forms of that scope, so those are told apart by their conversions alone; any other form may keep looking its names up in each scope.
      const written = spans && ((output?.overprintAdjustments ?? 0) > 0 || (output?.newInlineImages.length ?? 0) > 0);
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
      const text = `${String(interpretation.output?.id ?? -1)}|${children}|${pin}`;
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

  plan(): void {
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
        const pin = reaches.some(
          reach =>
            (reach.interpretation.output?.overprintAdjustments ?? 0) > 0 ||
            (reach.interpretation.output?.newInlineImages.length ?? 0) > 0 ||
            reach.dos.some(({ child }) => this.groupsOf(child.invocation.id).size > 1),
        );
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
    for (const id of forms) {
      this.chooseOriginal(id, fixed.get(id) ?? []);
    }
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

  // A Do operator that cannot name a copy needs the original of the form it names, and an annotation, a Pattern category or CharProcs names its appearance, pattern or glyph by the original object, so those uses keep the original.
  private chooseOriginal(id: string, fixed: ReadonlyArray<Reach>): void {
    const required = new Set(fixed.map(child => this.key(child)));
    for (const reach of this.relevant(id)) {
      if (reach.invocation.kind !== 'form') {
        required.add(this.key(reach));
      }
    }
    if (required.size > 1) {
      throw new UnsupportedFeatureError('a pattern, appearance or Type 3 glyph is painted in ways that convert it differently', 'shared-carrier');
    }
    const [original] = required.size === 0 ? this.groupsOf(id).keys() : required;
    if (original !== undefined) {
      this.originals.set(id, original);
    }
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
    const { output } = interpretation;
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
      start: representative.invocation.start.state,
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
    const reaches = this.relevant(id);
    const [first] = reaches;
    if (first === undefined || first.invocation.fallback) {
      return first;
    }
    const output = first.interpretation.output;
    // Overprint states and image XObjects that conversion adds are written into Resources of the carrier's own, made from the scope of the reach it keeps, and so is a Do renamed to name a copy.
    const writesResources = (output?.overprintAdjustments ?? 0) > 0 || (output?.newInlineImages.length ?? 0) > 0;
    const carrier = first.invocation.kind !== 'glyph';
    if (carrier && writesResources && !this.takesResources(id)) {
      throw new UnsupportedFeatureError('a pattern, appearance or Type 3 glyph is painted in ways that convert it differently', 'shared-carrier');
    }
    const renamed = this.renamable(id) && first.dos.some(({ child }) => this.copied(child));
    // Through such Resources every reach paints the forms and patterns of the first reach's scope, which must then paint what its own would.
    const written = carrier && !first.invocation.ownResources && this.spansScopes(id) && (writesResources || renamed);
    if (new Set(reaches.map(reach => (written ? String(this.deep(reach)) : this.carrierKey(reach)))).size > 1) {
      throw new UnsupportedFeatureError('a pattern, appearance or Type 3 glyph is painted in ways that convert it differently', 'shared-carrier');
    }
    return first;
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
      const text = `${String(top.reach.interpretation.output?.id ?? -1)}|${dos.join(',')}|${patterns.join(',')}`;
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
    return `${String(reach.interpretation.output?.id ?? -1)}|${copies.join(',')}`;
  }
}
