import {
  applyTagDelta,
  isStructuredTag,
  normalizeTag,
  validatedTags,
} from './tag-values';

describe('Phase 4 tag validation', () => {
  it('trims, deduplicates, preserves casing and counts only Unicode code points after the custom prefix', () => {
    expect(
      validatedTags([
        ' A+ ',
        'A+',
        'a+',
        'emotion:custom: ' + '🙂'.repeat(32) + ' ',
      ]),
    ).toEqual(['A+', 'a+', 'emotion:custom:' + '🙂'.repeat(32)]);
    expect(normalizeTag('emotion:custom: Calm ')).toBe('emotion:calm');
    expect(normalizeTag(' emotion:calm ')).toBe('emotion:calm');
    expect(normalizeTag('rule:broke_stop')).toBe('rule:broke_stop');
  });
  it.each([
    'emotion:invalid',
    'Emotion:calm',
    'RULE:followed',
    'rule :followed',
    'emotion:custom: ',
    'emotion:custom:' + '🙂'.repeat(33),
    'x'.repeat(33),
    ' ',
  ])('rejects invalid %s', (tag) => expect(() => normalizeTag(tag)).toThrow());
  it('keeps an invalid legacy value unchanged until explicitly removed', () => {
    const legacy = ['emotion:unknown', 'x'.repeat(35), ' old tag '];
    expect(validatedTags([...legacy, 'new'], legacy)).toEqual([
      ...legacy,
      'new',
    ]);
    expect(
      applyTagDelta(legacy, ['new'], [' old tag ', 'emotion:unknown']),
    ).toEqual(['x'.repeat(35), 'new']);
    expect(() => applyTagDelta(legacy, ['emotion:unknown'], [])).toThrow();
  });
  it('checks the resulting union atomically and allows reducing legacy over-cap arrays', () => {
    const twenty = Array.from({ length: 20 }, (_, i) => 'tag' + i);
    expect(() => applyTagDelta(twenty, ['new'], [])).toThrow();
    expect(applyTagDelta(twenty, ['new'], ['tag0'])).toHaveLength(20);
    const legacy = [...twenty, 'legacy', 'legacy2'];
    expect(applyTagDelta(legacy, [], ['legacy2'])).toHaveLength(21);
    expect(() => applyTagDelta(legacy, ['new'], ['legacy2'])).toThrow();
  });
  it('only exposes valid structured tags to behavioral context', () => {
    expect(
      [
        'emotion:custom:Hopeful',
        'rule:followed',
        'emotion:fomo',
        'ordinary',
        'rule:no',
        'emotion:custom:',
        'Emotion:fomo',
      ].filter(isStructuredTag),
    ).toEqual(['emotion:custom:Hopeful', 'rule:followed', 'emotion:fomo']);
  });
});
