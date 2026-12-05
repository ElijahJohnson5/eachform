// Enum-like values in plain words for the default badge: `in_progress` reads "In progress",
// `open` reads "Open". Anything that is not a lowercase identifier (a name, a sentence, a number,
// text in a script without case) is left exactly as it is.

const IDENTIFIER = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/;

/** `in_progress` -> `In progress`; other text unchanged. */
export function humanizeEnum(value: string): string {
  if (!IDENTIFIER.test(value)) return value;
  const words = value.replaceAll(/[_-]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
