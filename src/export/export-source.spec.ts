import { BLANK_TEXT_PATTERN, isBlank, LoadBudget } from './export-source';

describe('export source text rules', () => {
  it('calls text blank exactly when JavaScript trims it to nothing', () => {
    for (let code = 0; code <= 0xffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const c = String.fromCharCode(code);
      if (isBlank(c) !== !c.trim()) {
        throw new Error(`U+${code.toString(16)} disagrees`);
      }
    }
    expect(isBlank(null)).toBe(true);
    expect(isBlank(' \t\n\u3000 ')).toBe(true);
    expect(isBlank(' note ')).toBe(false);
  });

  it('keeps one pattern for the database and the loader', () => {
    expect(new RegExp(BLANK_TEXT_PATTERN).test('\u2028')).toBe(true);
  });

  it('refuses rich states past the byte budget before they are read, counting each once', () => {
    const budget = new LoadBudget(1_000, 100);
    budget.checkRich([{ key: 'trade:editorState:a', bytes: 300 }]);
    // The same trade note read again for the journal doesn't count twice.
    budget.checkRich([{ key: 'trade:editorState:a', bytes: 300 }]);
    expect(() =>
      budget.checkRich([{ key: 'journal:editorState:b', bytes: 101 }]),
    ).toThrow(expect.objectContaining({ reason: 'text', limit: 400 }));
  });
});
