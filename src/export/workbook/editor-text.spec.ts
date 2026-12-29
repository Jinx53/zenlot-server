import { editorStateText, noteText } from './editor-text';

const text = (value: string) => ({ type: 'text', text: value });
const block = (type: string, ...children: unknown[]) => ({ type, children });
const state = (...children: unknown[]) =>
  JSON.stringify({ root: { type: 'root', children } });

describe('editorStateText', () => {
  it('reads paragraphs, headings, lists and line breaks as lines', () => {
    expect(
      editorStateText(
        state(
          block('heading', text('London open')),
          block('paragraph', text('Waited for '), text('the retest')),
          block(
            'list',
            block('listitem', text('Entry on close')),
            block('listitem', text('Stop under the low')),
          ),
          block('paragraph', text('One'), { type: 'linebreak' }, text('Two')),
        ),
      ),
    ).toBe(
      'London open\nWaited for the retest\nEntry on close\nStop under the low\nOne\nTwo',
    );
  });

  it('separates table cells with tabs and rows with lines', () => {
    expect(
      editorStateText(
        state(
          block(
            'table',
            block(
              'tablerow',
              block('tablecell', block('paragraph', text('Pair'))),
              block('tablecell', block('paragraph', text('Result'))),
            ),
            block(
              'tablerow',
              block('tablecell', block('paragraph', text('EURUSD'))),
              block('tablecell', block('paragraph', text('+2R'))),
            ),
          ),
        ),
      ),
    ).toBe('Pair\tResult\nEURUSD\t+2R');
  });

  it('gives nothing for blank, malformed or rootless input', () => {
    expect(editorStateText(null)).toBe('');
    expect(editorStateText('   ')).toBe('');
    expect(editorStateText('{not json')).toBe('');
    expect(editorStateText('{"other":1}')).toBe('');
    expect(editorStateText('null')).toBe('');
  });

  it('stops at the cell limit and skips nesting deeper than any real note', () => {
    const long = state(block('paragraph', text('x'.repeat(40_000))));
    expect(editorStateText(long)).toHaveLength(32_767);
    let deep: unknown = text('hidden');
    for (let i = 0; i < 200; i++) deep = block('quote', deep);
    expect(editorStateText(state(deep))).toBe('');
  });
});

describe('noteText', () => {
  const rich = state(block('paragraph', text('From the editor')));

  it('keeps saved plain text', () => {
    expect(noteText('Typed note', rich)).toBe('Typed note');
  });

  it('uses the rich text when the plain text is blank', () => {
    expect(noteText(null, rich)).toBe('From the editor');
    expect(noteText('  ', rich)).toBe('From the editor');
  });

  it('keeps what it had when neither holds text', () => {
    expect(noteText(null, null)).toBeNull();
    expect(noteText('', state())).toBeNull();
  });
});
