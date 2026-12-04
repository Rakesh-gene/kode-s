/**
 * Markdown and code highlighting for the chat pages, as page script. Pure functions from text to
 * plain structures (no DOM), so unit tests can run them in Node; chatView.ts turns the structures
 * into elements. Written as String.raw so the JavaScript reads as it runs (a backtick is \x60).
 *
 * - mdBlocks(text): paragraphs, headings, fenced code (also unclosed, while an answer streams),
 *   lists (nested by indentation, with code inside items), quotes, tables, rules.
 * - mdInline(text): code spans, links, bare URLs, bold, italic, strikethrough.
 * - hlTokens(code, lang): [class, text] pairs for common languages; unknown ones stay plain.
 */
export const MARKDOWN_JS = String.raw`
  const MD_FENCE = /^(\s*)(\x60{3,}|~{3,})\s*([^\s\x60]*)[^\x60]*$/;
  const MD_HEAD = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  const MD_HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const MD_QUOTE = /^ {0,3}>\s?(.*)$/;
  const MD_LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const MD_TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
  const mdBlank = (l) => l === undefined || !l.trim();
  const mdIndent = (s) => s.replace(/\t/g, '    ').length;

  /** Removes up to n leading spaces. */
  function mdDedent(line, n) {
    let k = 0;
    while (k < n && k < line.length && line[k] === ' ') k++;
    return line.slice(k);
  }

  /** Reads a fenced block starting at lines[i]; returns its block and the next line index. */
  function mdFence(lines, i) {
    const m = MD_FENCE.exec(lines[i]);
    const indent = m[1].length, fence = m[2], lang = m[3] || '';
    const close = new RegExp('^\\s*' + (fence[0] === '~' ? '~' : '\x60') + '{' + fence.length + ',}\\s*$');
    const body = [];
    let j = i + 1, open = true;
    for (; j < lines.length; j++) {
      if (close.test(lines[j])) { open = false; j++; break; }
      body.push(mdDedent(lines[j], indent));
    }
    return [{ t: 'code', lang: lang.toLowerCase(), text: body.join('\n'), open }, j];
  }

  function mdTableCells(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  }

  /** A header row, then a separator row with as many cells (| --- | :-: |). */
  function mdStartsTable(lines, i) {
    const sep = lines[i + 1];
    if (!lines[i].includes('|') || sep === undefined || !sep.includes('|') || !MD_TABLE_SEP.test(sep)) return false;
    return mdTableCells(lines[i]).length === mdTableCells(sep).length;
  }

  /** A line that ends a paragraph: anything that starts another block. */
  function mdInterrupts(lines, i) {
    const l = lines[i];
    return mdBlank(l) || MD_FENCE.test(l) || MD_HEAD.test(l) || MD_HR.test(l) || MD_QUOTE.test(l) || MD_LIST.test(l) || mdStartsTable(lines, i);
  }

  /** List items in order, each with its indentation; nested lists are rebuilt from it. */
  function mdList(lines, i) {
    const items = [];
    while (i < lines.length) {
      const l = lines[i];
      let m = MD_LIST.exec(l);
      if (m) {
        items.push({ indent: mdIndent(m[1]), content: mdIndent(m[1]) + m[2].length + 1, ordered: /\d/.test(m[2]), start: parseInt(m[2], 10) || 1, lines: [m[3]], children: [] });
        i++;
        continue;
      }
      const item = items[items.length - 1];
      if (mdBlank(l)) {
        // A blank line ends the list, unless an item or an indented continuation follows.
        let j = i + 1;
        while (j < lines.length && mdBlank(lines[j])) j++;
        if (j < lines.length && (MD_LIST.test(lines[j]) || mdIndent(/^\s*/.exec(lines[j])[0]) >= 2)) {
          if (!MD_LIST.test(lines[j])) item.lines.push('');
          i = j;
          continue;
        }
        break;
      }
      if (MD_FENCE.test(l) && mdIndent(/^\s*/.exec(l)[0]) >= Math.min(item.content, 2)) {
        // A code block inside the item, kept whole even if its lines look like list items.
        const start = i;
        const [, next] = mdFence(lines, i);
        for (let k = start; k < next; k++) item.lines.push(mdDedent(lines[k], item.content));
        i = next;
        continue;
      }
      if (/^\s+\S/.test(l) || !mdInterrupts(lines, i)) {
        // An indented line continues the item; so does a plain line right after it.
        item.lines.push(mdDedent(l, item.content));
        i++;
        continue;
      }
      break;
    }
    const root = { indent: -1, children: [] };
    const stack = [root];
    for (const it of items) {
      while (stack.length > 1 && stack[stack.length - 1].indent >= it.indent) stack.pop();
      stack[stack.length - 1].children.push(it);
      stack.push(it);
    }
    const strip = (n) => ({ ordered: n.ordered, start: n.start, lines: n.lines, children: n.children.map(strip) });
    return [{ t: 'list', items: root.children.map(strip) }, i];
  }

  function mdBlocks(src) {
    const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (mdBlank(line)) { i++; continue; }
      let m;
      if (MD_FENCE.test(line)) { const [b, next] = mdFence(lines, i); out.push(b); i = next; continue; }
      if ((m = MD_HEAD.exec(line))) { out.push({ t: 'h', level: m[1].length, text: m[2] }); i++; continue; }
      if (MD_HR.test(line)) { out.push({ t: 'hr' }); i++; continue; }
      if (MD_QUOTE.test(line)) {
        const body = [];
        while (i < lines.length && (m = MD_QUOTE.exec(lines[i]))) { body.push(m[1]); i++; }
        out.push({ t: 'quote', blocks: mdBlocks(body.join('\n')) });
        continue;
      }
      if (mdStartsTable(lines, i)) {
        const head = mdTableCells(line);
        const align = mdTableCells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
        const rows = [];
        i += 2;
        while (i < lines.length && !mdBlank(lines[i]) && lines[i].includes('|')) { rows.push(mdTableCells(lines[i])); i++; }
        out.push({ t: 'table', head, align, rows });
        continue;
      }
      if (MD_LIST.test(line)) { const [b, next] = mdList(lines, i); out.push(b); i = next; continue; }
      const para = [line.trim()];
      i++;
      while (i < lines.length && !mdInterrupts(lines, i)) { para.push(lines[i].trim()); i++; }
      out.push({ t: 'p', text: para.join('\n') });
    }
    return out;
  }

  // Code spans, links, bare URLs, bold, bold, strikethrough, italic, italic (in that order).
  const MD_INLINE = /(\x60+)([\s\S]*?[^\x60])\1(?!\x60)|\[([^\]\n]+)\]\(([^()\s]+(?:\([^()\s]*\))?)(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>()\[\]\x60]+[^\s<>()\[\]\x60.,;:!?'"])|\*\*(?=\S)([\s\S]*?\S)\*\*|(?<![\w_])__(?=\S)([\s\S]*?\S)__(?![\w_])|~~(?=\S)([\s\S]*?\S)~~|(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])|(?<![\w_])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w_])/g;

  function mdInline(text) {
    const out = [];
    const re = new RegExp(MD_INLINE.source, 'g');
    let last = 0, m;
    const push = (tok) => out.push(tok);
    while ((m = re.exec(text))) {
      if (m.index > last) push({ t: 'text', v: text.slice(last, m.index) });
      if (m[1] !== undefined) {
        let v = m[2];
        if (/^ [\s\S]* $/.test(v) && v.trim()) v = v.slice(1, -1);
        push({ t: 'code', v });
      } else if (m[3] !== undefined) push({ t: 'link', href: m[4], kids: mdInline(m[3]) });
      else if (m[5] !== undefined) push({ t: 'url', v: m[5] });
      else if (m[6] !== undefined || m[7] !== undefined) push({ t: 'b', kids: mdInline(m[6] !== undefined ? m[6] : m[7]) });
      else if (m[8] !== undefined) push({ t: 's', kids: mdInline(m[8]) });
      else push({ t: 'i', kids: mdInline(m[9] !== undefined ? m[9] : m[10]) });
      last = re.lastIndex;
    }
    if (last < text.length) push({ t: 'text', v: text.slice(last) });
    return out;
  }

  // ---- code highlighting
  const HL_NUM = /\b(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[a-zA-Z]{0,2}\b/.source;
  const HL_C_COMMENT = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/.source;
  const HL_HASH_COMMENT = /#[^\n]*/.source;
  const HL_DQ = /"(?:[^"\\\n]|\\.)*"?/.source;
  const HL_SQ = /'(?:[^'\\\n]|\\.)*'?/.source;
  const HL_BQ = /\x60(?:[^\x60\\]|\\[\s\S])*\x60?/.source;
  const HL_PY_STR = /[rRbBfFuU]{0,2}(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?)/.source;
  const HL_LANGS = {};
  function hlDefine(names, cfg) {
    const words = new Set((cfg.kw || '').split(' ').filter(Boolean));
    const lits = new Set((cfg.lit || 'true false null').split(' '));
    const src = '(?<com>' + (cfg.com || '(?!)') + ')|(?<str>' + (cfg.str || '(?!)') + ')|(?<num>' + HL_NUM + ')|(?<word>' + (cfg.word || '[A-Za-z_$][\\w$]*') + ')';
    const lang = { re: new RegExp(src, 'g'), words, lits, ci: !!cfg.ci, props: !!cfg.props, types: cfg.types !== false };
    for (const n of names.split(' ')) HL_LANGS[n] = lang;
  }
  const JS_KW = 'abstract as async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function get if implements import in instanceof interface keyof let namespace new of private protected public readonly return satisfies set static super switch this throw try type typeof var void while with yield';
  hlDefine('js javascript jsx mjs cjs ts typescript tsx', { com: HL_C_COMMENT, str: HL_DQ + '|' + HL_SQ + '|' + HL_BQ, kw: JS_KW, lit: 'true false null undefined NaN Infinity' });
  hlDefine('json jsonc json5', { com: HL_C_COMMENT, str: HL_DQ, kw: '', props: true, types: false });
  hlDefine('py python', { com: HL_HASH_COMMENT, str: HL_PY_STR, kw: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case self cls print', lit: 'True False None' });
  hlDefine('go golang', { com: HL_C_COMMENT, str: HL_DQ + '|' + HL_SQ + '|' + HL_BQ, kw: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var', lit: 'true false nil iota' });
  hlDefine('rs rust', { com: HL_C_COMMENT, str: HL_DQ, kw: 'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while', lit: 'true false None Some Ok Err' });
  hlDefine('java kotlin kt scala groovy', { com: HL_C_COMMENT, str: HL_DQ + '|' + HL_SQ, kw: 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for fun if implements import instanceof int interface long native new object override package private protected public return short static super switch synchronized this throw throws transient try val var void volatile when while record sealed data', lit: 'true false null' });
  hlDefine('cs csharp c#', { com: HL_C_COMMENT, str: HL_DQ + '|' + HL_SQ, kw: 'abstract as async await base bool break byte case catch char class const continue decimal default delegate do double else enum event explicit extern finally fixed float for foreach get goto if implicit in init int interface internal is lock long namespace new object operator out override params private protected public readonly record ref return sbyte sealed set short sizeof static string struct switch this throw try typeof uint ulong unchecked unsafe ushort using var virtual void volatile while with yield', lit: 'true false null' });
  hlDefine('c h cpp c++ cc hpp cxx objc swift', { com: HL_C_COMMENT, str: HL_DQ + '|' + HL_SQ, kw: 'auto break case catch char class const constexpr continue default delete do double else enum explicit extern float for friend func goto guard if import inline int let long namespace new operator override private protected public register return short signed sizeof static struct switch template this throw try typedef typename union unsigned using var virtual void volatile while', lit: 'true false NULL nullptr nil' });
  hlDefine('rb ruby', { com: HL_HASH_COMMENT, str: HL_DQ + '|' + HL_SQ, kw: 'alias and begin break case class def defined do else elsif end ensure for if in module next not or redo rescue retry return self super then undef unless until when while yield require attr_accessor', lit: 'true false nil' });
  hlDefine('php', { com: HL_C_COMMENT + '|' + HL_HASH_COMMENT, str: HL_DQ + '|' + HL_SQ, kw: 'abstract and array as break case catch class const continue declare default do echo else elseif empty extends final finally fn for foreach function global if implements include interface isset match namespace new private protected public require return static switch throw trait try use var while yield', lit: 'true false null' });
  hlDefine('sh bash shell zsh console shellsession dockerfile docker makefile make', { com: HL_HASH_COMMENT, str: HL_DQ + '|' + HL_SQ, word: '\\$\\{?[A-Za-z_][\\w]*\\}?|[A-Za-z_][\\w-]*', kw: 'if then else elif fi case esac for while until do done in function return export local exit set unset source alias cd echo sudo FROM RUN CMD COPY ADD ENV ARG WORKDIR EXPOSE ENTRYPOINT USER VOLUME LABEL', types: false });
  hlDefine('ps1 powershell pwsh', { com: HL_HASH_COMMENT, str: HL_DQ + '|' + HL_SQ, word: '\\$[A-Za-z_][\\w:]*|[A-Za-z_][\\w-]*', kw: 'if else elseif foreach for while do switch function param return try catch finally throw begin process end', lit: '$true $false $null', ci: true, types: false });
  hlDefine('sql', { com: /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/.source, str: HL_SQ + '|' + HL_DQ, kw: 'select from where and or not insert into values update set delete create table view alter drop index join left right inner outer full cross on group by order having limit offset as distinct is in like between union all case when then else end primary key foreign references default unique constraint returning with exists asc desc', lit: 'true false null', ci: true, types: false });
  hlDefine('yaml yml', { com: HL_HASH_COMMENT, str: HL_DQ + '|' + HL_SQ, word: '[A-Za-z_][\\w.-]*', kw: '', lit: 'true false null yes no on off', props: true, types: false });
  hlDefine('toml ini cfg properties env', { com: HL_HASH_COMMENT + '|;[^\\n]*', str: HL_DQ + '|' + HL_SQ, word: '[A-Za-z_][\\w.-]*', kw: '', props: true, types: false });
  hlDefine('css scss less', { com: HL_C_COMMENT, str: HL_DQ + '|' + HL_SQ, word: '[A-Za-z_-][\\w-]*', kw: 'important media import from to and not only', props: true, types: false });

  /** [class, text] pairs; class is '' for plain text. */
  function hlTokens(code, lang) {
    code = String(code);
    const name = String(lang || '').toLowerCase();
    if (name === 'diff' || name === 'patch') {
      return code.split('\n').map((l, i, a) => [l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'meta' : '', l + (i < a.length - 1 ? '\n' : '')]);
    }
    if (['html', 'xml', 'svg', 'vue', 'xaml', 'csproj', 'jsx-html'].includes(name)) return hlMarkup(code);
    const L = HL_LANGS[name];
    if (!L) return [['', code]];
    const out = [];
    const re = new RegExp(L.re.source, 'g');
    let last = 0, m;
    while ((m = re.exec(code))) {
      if (m[0] === '') { re.lastIndex++; continue; }
      if (m.index > last) out.push(['', code.slice(last, m.index)]);
      const g = m.groups;
      let cls = '';
      const after = code.slice(re.lastIndex, re.lastIndex + 40);
      if (g.com !== undefined) cls = 'com';
      else if (g.str !== undefined) cls = L.props && /^\s*:(?!:)/.test(after) ? 'prop' : 'str';
      else if (g.num !== undefined) cls = 'num';
      else {
        const w = L.ci ? g.word.toLowerCase() : g.word;
        if (L.lits.has(L.ci ? w : g.word)) cls = 'lit';
        else if (L.words.has(w)) cls = 'kw';
        else if (g.word[0] === '$') cls = 'var';
        else if (L.props && /^\s*[:=](?![:=])/.test(after)) cls = 'prop';
        else if (/^\s*\(/.test(after)) cls = 'fn';
        else if (L.types && /^[A-Z][a-z0-9]/.test(g.word)) cls = 'type';
      }
      out.push([cls, m[0]]);
      last = re.lastIndex;
    }
    if (last < code.length) out.push(['', code.slice(last)]);
    return out;
  }

  function hlMarkup(code) {
    const out = [];
    const re = /(?<com><!--[\s\S]*?(?:-->|$))|(?<tag><\/?[A-Za-z][\w:.-]*|\/?>)|(?<attr>[A-Za-z_:@][\w:.-]*(?==))|(?<str>"[^"]*"|'[^']*')/g;
    let last = 0, m;
    while ((m = re.exec(code))) {
      if (m.index > last) out.push(['', code.slice(last, m.index)]);
      const g = m.groups;
      out.push([g.com !== undefined ? 'com' : g.tag !== undefined ? 'kw' : g.attr !== undefined ? 'prop' : 'str', m[0]]);
      last = re.lastIndex;
    }
    if (last < code.length) out.push(['', code.slice(last)]);
    return out;
  }
`;
