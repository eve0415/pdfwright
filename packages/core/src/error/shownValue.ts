/**
 * A caller's value as a refusal message shows it: a string, number or boolean quoted, null as null, and anything else by its type.
 * Nothing is serialized, so no value a caller without type checking can pass, such as a bigint or an object that contains itself, makes building the message throw.
 */
export const shownValue = (value: unknown): string => {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(String(value));
  }
  return value === null ? 'null' : typeof value;
};
