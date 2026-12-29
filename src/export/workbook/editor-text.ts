/**
 * Readable text from a Lexical editor state (the JSON the app stores for
 * notes, journals and reflections). The export writes plain text; a record
 * saved with only its rich state would otherwise show an empty cell.
 */

/** Excel's own limit for one cell; nothing past it would be written. */
const MAX_CHARS = 32_767;
/** Lexical trees are shallow; deeper input is malformed and skipped. */
const MAX_DEPTH = 64;

/** Nodes that end a line of their own. */
const BLOCKS = new Set([
  'paragraph',
  'heading',
  'quote',
  'listitem',
  'code',
  'tablerow',
]);

type Node = { type?: unknown; text?: unknown; children?: unknown };

const isNode = (value: unknown): value is Node =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function editorStateText(state: string | null | undefined): string {
  if (!state?.trim()) return '';
  let root: unknown;
  try {
    root = (JSON.parse(state) as { root?: unknown } | null)?.root;
  } catch {
    return '';
  }
  if (!isNode(root)) return '';

  let out = '';
  const full = () => out.length >= MAX_CHARS;
  const newline = () => {
    if (out && !out.endsWith('\n')) out += '\n';
  };

  // Inside a table cell, lines join with spaces so each row stays one line.
  const visit = (node: Node, depth: number, inCell: boolean) => {
    if (full() || depth > MAX_DEPTH) return;
    if (typeof node.text === 'string') out += node.text;
    if (node.type === 'linebreak') out += inCell ? ' ' : '\n';
    else if (node.type === 'tab') out += '\t';
    const children = Array.isArray(node.children) ? node.children : [];
    const cell = inCell || node.type === 'tablecell';
    children.forEach((child, i) => {
      if (!isNode(child)) return;
      if (node.type === 'tablerow' && i > 0) out += '\t';
      visit(child, depth + 1, cell);
    });
    if (typeof node.type === 'string' && BLOCKS.has(node.type)) {
      if (inCell && node.type !== 'tablerow') out += ' ';
      else newline();
    }
  };

  visit(root, 0, false);
  return out
    .replace(/ +(?=[\t\n]|$)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_CHARS);
}

/** The saved plain text, or the rich state's text when plain text is blank. */
export function noteText(
  plainText: string | null | undefined,
  editorState: string | null | undefined,
): string | null {
  if (plainText?.trim()) return plainText;
  return editorStateText(editorState) || plainText || null;
}
