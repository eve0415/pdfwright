import type { RevisedObjects } from '../operation/itemWork.ts';

/**
 * Gives what `make` makes, made anew once an edit has been made through any of `resolvers`, such as from a callback of either document during a comparison, since any reference may then resolve to something else.
 * What was worked out from an object belongs in what was given before the object was read, so that an edit made while it was read drops it too.
 */
export const untilEdited = <Kept>(resolvers: ReadonlyArray<RevisedObjects>, make: () => Kept): (() => Kept) => {
  let revisions = resolvers.map(resolver => resolver.objectRevision);
  let kept = make();
  return () => {
    if (resolvers.some((resolver, index) => resolver.objectRevision !== revisions[index])) {
      revisions = resolvers.map(resolver => resolver.objectRevision);
      kept = make();
    }
    return kept;
  };
};
