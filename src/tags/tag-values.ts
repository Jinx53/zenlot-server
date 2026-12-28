import { BadRequestException } from '@nestjs/common';

export const EMOTIONS = [
  'calm',
  'confident',
  'anxious',
  'fomo',
  'greedy',
  'overconfident',
  'frustrated',
  'revenge',
  'bored',
].map((v) => 'emotion:' + v);
export const RULES = ['followed', 'broke_stop', 'early_exit', 'oversize'].map(
  (v) => 'rule:' + v,
);
export const SUGGESTED = [
  'london-session',
  'new-york-session',
  'news',
  'high-impact',
  'A+',
  'missed-opportunity',
  'revenge-day',
  'overtraded',
  'patience',
  'breakout',
  'range',
  'trend',
];
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 32;
const CUSTOM = 'emotion:custom:';
const fixed = new Set([...EMOTIONS, ...RULES]);

function invalid(code: string, message: string): never {
  throw new BadRequestException({ code, message });
}

function validateLength(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return invalid('TAG_INVALID', 'Enter a tag.');
  if ([...trimmed].length > MAX_TAG_LENGTH)
    return invalid('TAG_TOO_LONG', 'Tags can have at most 32 characters.');
  return trimmed;
}

/** Preserve user spelling; reserve the two structured namespaces, including
 * case variants, rather than accepting spoofed/unknown structured values. */
export function normalizeTag(value: string): string {
  const tag = value.trim();
  if (fixed.has(tag)) return tag;
  if (tag.startsWith(CUSTOM)) {
    const label = validateLength(tag.slice(CUSTOM.length));
    const listed = EMOTIONS.find(
      (v) => v.slice('emotion:'.length) === label.toLowerCase(),
    );
    return listed ?? CUSTOM + label;
  }
  if (/^(emotion|rule)\s*:/i.test(tag))
    return invalid('TAG_INVALID', 'Choose a supported emotion or rule tag.');
  return validateLength(tag);
}

export function isStructuredTag(value: string): boolean {
  if (fixed.has(value)) return true;
  if (!value.startsWith(CUSTOM)) return false;
  const label = value.slice(CUSTOM.length);
  return (
    label.length > 0 &&
    label === label.trim() &&
    [...label].length <= MAX_TAG_LENGTH
  );
}

function cap(values: string[], previous: string[]): string[] {
  // Historical data can exceed the cap. Permit unchanged or strictly reducing
  // older arrays, but never use that allowance to introduce new tags.
  if (
    values.length > MAX_TAGS &&
    (values.length > previous.length ||
      values.some((value) => !previous.includes(value)))
  )
    return invalid('TAG_LIMIT', 'A trade or journal can have at most 20 tags.');
  return values;
}

export function validatedTags(
  values: string[],
  previous: string[] = [],
): string[] {
  if (!Array.isArray(values))
    return invalid('TAG_INVALID', 'Use an array of tags.');
  return cap(
    [
      ...new Set(
        values.map((v) => (previous.includes(v) ? v : normalizeTag(v))),
      ),
    ],
    previous,
  );
}

export function applyTagDelta(
  previous: string[],
  add: string[],
  remove: string[],
): string[] {
  // Exact removals let users delete invalid legacy values. Ordinary removals
  // also accept surrounding whitespace as on additions.
  const removed = new Set(
    remove.flatMap((v) => (previous.includes(v) ? [v] : [v.trim()])),
  );
  const additions = add.map(normalizeTag);
  return cap(
    [...new Set([...previous.filter((v) => !removed.has(v)), ...additions])],
    previous,
  );
}
