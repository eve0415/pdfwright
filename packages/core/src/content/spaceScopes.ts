import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { SpaceComponents } from '../parse/inlineImageData.ts';

import { latin1 } from '../object/objectValues.ts';
import { chargeItems } from '../operation/itemWork.ts';

type Name = Extract<PdfDirectObject, { kind: 'name' }>;

/**
 * Scopes that content can look its names up in, at least one, which divide by the number of components they give a colour space.
 * Each division is made once, so that any number of contents that share the scopes and name one space cost a look at each scope together (CWE-770).
 */
export class SpaceScopes<Scope> {
  readonly scopes: readonly [Scope, ...ReadonlyArray<Scope>];
  private readonly componentsOf: (scope: Scope) => SpaceComponents;
  private readonly divisions = new Map<string, ReadonlyMap<number | undefined, SpaceScopes<Scope>>>();

  constructor(scopes: readonly [Scope, ...ReadonlyArray<Scope>], componentsOf: (scope: Scope) => SpaceComponents) {
    this.scopes = scopes;
    this.componentsOf = componentsOf;
  }

  /** The numbers of components that the first of the scopes gives. */
  get components(): SpaceComponents {
    return this.componentsOf(this.scopes[0]);
  }

  /** The scopes that give `space` each number of components, by that number, in the order of their first scopes. */
  by(space: Name): ReadonlyMap<number | undefined, SpaceScopes<Scope>> {
    const name = latin1(space.bytes);
    let division = this.divisions.get(name);
    if (division === undefined) {
      chargeItems(this.scopes.length);
      const parts = new Map<number | undefined, [Scope, ...Array<Scope>]>();
      for (const scope of this.scopes) {
        const count = this.componentsOf(scope)(space);
        const part = parts.get(count);
        if (part === undefined) {
          parts.set(count, [scope]);
        } else {
          part.push(scope);
        }
      }
      division = new Map(Array.from(parts, ([count, part]) => [count, parts.size === 1 ? this : new SpaceScopes(part, this.componentsOf)]));
      this.divisions.set(name, division);
    }
    return division;
  }
}
