import { describe, expect, it } from 'vitest';
import { MARKDOWN_JS } from '../../src/ui/webviewMarkdown';

// The same script the chat pages run, evaluated here without a DOM.
type Block = { t: string; [k: string]: unknown };
const md = new Function(`${MARKDOWN_JS}; return { mdBlocks, mdInline, hlTokens };`)() as {
  mdBlocks(text: string): Block[];
  mdInline(text: string): { t: string; v?: string; href?: string; kids?: unknown[] }[];
  hlTokens(code: string, lang: string): [string, string][];
};
const tick = '\x60';
const fence = tick.repeat(3);

describe("markdown in Claude's answers", () => {
  it('reads headings, paragraphs (keeping line breaks), rules and quotes', () => {
    expect(md.mdBlocks('## How it works\nFirst line\nsecond line\n\n---\n> a note\n> more')).toEqual([
      { t: 'h', level: 2, text: 'How it works' },
      { t: 'p', text: 'First line\nsecond line' },
      { t: 'hr' },
      { t: 'quote', blocks: [{ t: 'p', text: 'a note\nmore' }] },
    ]);
  });

  it('starts a list right after a paragraph, nests by indentation, and keeps code inside an item', () => {
    const blocks = md.mdBlocks(['Steps:', '1. Post the form', '   ' + fence + 'ts', '   - not an item', '   ' + fence, '2. Check it', '   - with bcrypt', '   - twice'].join('\n'));
    expect(blocks[0]).toEqual({ t: 'p', text: 'Steps:' });
    expect(blocks[1]).toEqual({
      t: 'list',
      items: [
        { ordered: true, start: 1, lines: ['Post the form', fence + 'ts', '- not an item', fence], children: [] },
        { ordered: true, start: 2, lines: ['Check it'], children: [{ ordered: false, start: 1, lines: ['with bcrypt'], children: [] }, { ordered: false, start: 1, lines: ['twice'], children: [] }] },
      ],
    });
  });

  it('reads fenced code, also unclosed while the answer streams, and tables with alignment', () => {
    expect(md.mdBlocks(fence + 'Python\ndef f():\n    return 1\n' + fence)).toEqual([{ t: 'code', lang: 'python', text: 'def f():\n    return 1', open: false }]);
    expect(md.mdBlocks('text\n' + fence + 'js\nconst a')).toEqual([{ t: 'p', text: 'text' }, { t: 'code', lang: 'js', text: 'const a', open: true }]);
    expect(md.mdBlocks('| A | B | C |\n|:--|:-:|--:|\n| 1 | a \\| b | 3 |')).toEqual([{ t: 'table', head: ['A', 'B', 'C'], align: ['', 'center', 'right'], rows: [['1', 'a | b', '3']] }]);
    // A rule under a line that happens to contain a pipe is not a table.
    expect(md.mdBlocks('use a | b\n---')).toEqual([{ t: 'p', text: 'use a | b' }, { t: 'hr' }]);
  });

  it('reads code spans, links, bare URLs, bold, italic and strikethrough, but not snake_case', () => {
    expect(md.mdInline(`see ${tick}src/a.ts:3${tick}, **bold _it_**, ~~old~~ and https://x.io/p.`)).toEqual([
      { t: 'text', v: 'see ' },
      { t: 'code', v: 'src/a.ts:3' },
      { t: 'text', v: ', ' },
      { t: 'b', kids: [{ t: 'text', v: 'bold ' }, { t: 'i', kids: [{ t: 'text', v: 'it' }] }] },
      { t: 'text', v: ', ' },
      { t: 's', kids: [{ t: 'text', v: 'old' }] },
      { t: 'text', v: ' and ' },
      { t: 'url', v: 'https://x.io/p' },
      { t: 'text', v: '.' },
    ]);
    expect(md.mdInline('[the docs](https://example.com/a_(b)) and my_snake_case_name')).toEqual([
      { t: 'link', href: 'https://example.com/a_(b)', kids: [{ t: 'text', v: 'the docs' }] },
      { t: 'text', v: ' and my_snake_case_name' },
    ]);
    expect(md.mdInline(`${tick.repeat(2)} a${tick}b ${tick.repeat(2)}`)).toEqual([{ t: 'code', v: `a${tick}b` }]);
  });
});

describe('code highlighting', () => {
  const classes = (code: string, lang: string) => md.hlTokens(code, lang).filter(([c]) => c).map(([c, v]) => `${c}:${v}`);

  it('colours keywords, strings, numbers, comments, functions and types', () => {
    expect(classes('const n = parse("x", 42) // done\nclass A extends Base {}', 'ts')).toEqual(['kw:const', 'fn:parse', 'str:"x"', 'num:42', 'com:// done', 'kw:class', 'kw:extends', 'type:Base']);
    expect(classes('def f(x):\n    """doc"""\n    return None  # no', 'python')).toEqual(['kw:def', 'fn:f', 'str:"""doc"""', 'kw:return', 'lit:None', 'com:# no']);
  });

  it('colours JSON and YAML keys, diff lines and markup', () => {
    expect(classes('{ "name": "kode-s", "ok": true }', 'json')).toEqual(['prop:"name"', 'str:"kode-s"', 'prop:"ok"', 'lit:true']);
    expect(classes('build:\n  run: npm test', 'yaml')).toEqual(['prop:build', 'prop:run']);
    expect(classes('@@ -1 +1 @@\n-old\n+new', 'diff')).toEqual(['meta:@@ -1 +1 @@\n', 'del:-old\n', 'add:+new']);
    expect(classes('<a href="x">hi</a>', 'html')).toEqual(['kw:<a', 'prop:href', 'str:"x"', 'kw:>', 'kw:</a', 'kw:>']);
  });

  it('leaves unknown languages as plain text, whole', () => {
    expect(md.hlTokens('anything <here>', 'brainfuck')).toEqual([['', 'anything <here>']]);
  });
});
