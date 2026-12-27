import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { SpaceComponents } from '../parse/inlineImageData.ts';
import type { SpaceScopes } from './spaceScopes.ts';

import { latin1 } from '../object/objectValues.ts';

type Name = Extract<PdfDirectObject, { kind: 'name' }>;

/** What a reading of the content gave. */
interface Reading<Value> {
  readonly value: Value;
}

/** A space the readings asked the number of components of, and what follows for each number given. */
interface Question<Value> {
  readonly space: Name;
  readonly answers: Map<number | undefined, Step<Value>>;
}

type Step<Value> = Reading<Value> | Question<Value>;

interface Answer {
  readonly space: Name;
  readonly count: number | undefined;
}

/** A reading in progress: `components` is what it reads the content with, and `keep` takes what it gave once it has ended. */
export interface SpaceReading<Value> {
  readonly components: SpaceComponents;
  readonly keep: (value: Value) => void;
}

// The steps that lead through the answers from `from` on to `value`.
const chain = <Value>(answers: ReadonlyArray<Answer>, from: number, value: Value): Step<Value> =>
  answers.slice(from).reduceRight<Step<Value>>((next, { space, count }) => ({ space, answers: new Map([[count, next]]) }), { value });

/**
 * What the readings of one content stream gave, for a caller that meets the stream again with other resources.
 * Content reads the same with any resources, except that an inline image's data is measured by the space its parameters name in them (ISO 32000-1:2008, 8.9.7), so a reading holds for the resources that give each space it asked for the same number of components.
 * The first space asked for is always the same, and the next depends only on the numbers given before it, so finding a reading asks for each of its spaces once.
 */
export class SpaceReadings<Value> {
  private first: Step<Value> | undefined = undefined;

  /** Whether what the content gives depends on the spaces its resources name. */
  get dependent(): boolean {
    return this.first !== undefined && 'answers' in this.first;
  }

  /** The reading kept for resources that give the numbers of components `components` gives, or undefined when none was. */
  kept(components: SpaceComponents): Reading<Value> | undefined {
    let step = this.first;
    while (step !== undefined && 'answers' in step) {
      step = step.answers.get(components(step.space));
    }
    return step;
  }

  /** Starts a reading with `components`, whose value is kept with the numbers they gave it. */
  begin(components: SpaceComponents): SpaceReading<Value> {
    const answers: Array<Answer> = [];
    const known = new Map<string, number | undefined>();
    return {
      components: space => {
        // Resources tell nothing of a space the parameters give as an array.
        if (space.kind !== 'name') {
          return components(space);
        }
        const name = latin1(space.bytes);
        if (known.has(name)) {
          return known.get(name);
        }
        const count = components(space);
        known.set(name, count);
        answers.push({ space, count });
        return count;
      },
      keep: value => {
        let step = this.first;
        if (step === undefined) {
          this.first = chain(answers, 0, value);
          return;
        }
        for (const [index, { count }] of answers.entries()) {
          if (!('answers' in step)) {
            return;
          }
          const next = step.answers.get(count);
          if (next === undefined) {
            step.answers.set(count, chain(answers, index + 1, value));
            return;
          }
          step = next;
        }
      },
    };
  }

  /** The reading kept for `components`, or what `read` gives with them, which is then kept. */
  read(components: SpaceComponents, read: (components: SpaceComponents) => Value): Value {
    const kept = this.kept(components);
    if (kept !== undefined) {
      return kept.value;
    }
    const reading = this.begin(components);
    const value = read(reading.components);
    reading.keep(value);
    return value;
  }

  /** What the content gives with each of `scopes`: every reading once, those not kept made by `read`, with the scopes that give it. */
  *each<Scope>(
    scopes: SpaceScopes<Scope>,
    read: (components: SpaceComponents) => Value,
  ): Generator<{ readonly value: Value; readonly scopes: SpaceScopes<Scope> }> {
    this.read(scopes.components, read);
    const pending = [{ step: this.first, scopes }];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const { step } = next;
      if (step === undefined) {
        continue;
      }
      if (!('answers' in step)) {
        yield { value: step.value, scopes: next.scopes };
        continue;
      }
      for (const [count, part] of [...next.scopes.by(step.space)].toReversed()) {
        if (!step.answers.has(count)) {
          this.read(part.components, read);
        }
        pending.push({ step: step.answers.get(count), scopes: part });
      }
    }
  }
}
