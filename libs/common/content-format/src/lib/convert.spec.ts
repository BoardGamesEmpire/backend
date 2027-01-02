import { ContentFormat } from '@bge/database';
import type { Nodes } from 'mdast';
import { bbcodeTree } from './bbcode';
import { convertToMarkdown } from './convert';
import { growth } from './growth.fixture';
import { parseMarkdown } from './markdown';
import { plainTextToMarkdown } from './plain-text';

/**
 * What a reader sees of Markdown made only of paragraphs, text and hard
 * breaks: paragraphs apart by a blank line, a break as a newline. Throws on
 * any other node, which would mean some of the text was read as syntax.
 *
 * Bare web and email addresses are the exception, since Markdown makes them
 * links however they're escaped. They show as written, and go only to http,
 * https and mailto addresses.
 */
function shownText(markdown: string): string {
  const show = (node: Nodes): string => {
    switch (node.type) {
      case 'root': {
        return node.children.map(show).join('\n\n');
      }

      case 'paragraph': {
        return node.children.map(show).join('');
      }

      case 'link': {
        expect(node.url).toMatch(/^(https?|mailto):/);
        return node.children.map(show).join('');
      }

      case 'text': {
        return node.value;
      }

      case 'break': {
        return '\n';
      }

      default: {
        throw new Error(`Read as ${node.type}: ${JSON.stringify(markdown)}`);
      }
    }
  };

  return show(parseMarkdown(markdown));
}

describe('convertToMarkdown', () => {
  describe('plain text', () => {
    it.each([
      ['a line starting #1', '#1 pick of the year'],
      ['asterisks and underscores', 'Roll *two* dice, then __score__ them'],
      ['a numbered line', '1. Set up the board'],
      ['a dash, a quote mark and a rule', '- not a list\n> not a quote\n***'],
      ['brackets that look like a link', '[Catan](javascript:alert(1))'],
      ['raw HTML', '<script>alert(1)</script> <b>bold</b>'],
      ['an encoded entity', 'Tom &amp; Jerry &#38; friends'],
      ['backticks and a backslash', '`code` and C:\\Games\\'],
      ['a table', '| a | b |\n| - | - |\n| 1 | 2 |'],
      ['bare web and email addresses', 'See www.example.com, https://example.com or mail hello@example.com'],
    ])('shows %s as written', (_, text) => {
      const markdown = convertToMarkdown(text, ContentFormat.PlainText);

      expect(shownText(markdown)).toBe(text.replace(/[ \t]+$/gm, ''));
    });

    it('escapes an & that starts an entity, so it shows as an ampersand', () => {
      expect(convertToMarkdown('Tom &amp; Jerry', ContentFormat.PlainText)).toBe(String.raw`Tom \&amp; Jerry`);
    });

    it('starts a paragraph at a blank line and breaks the line at a single newline', () => {
      const text = 'First line\nsecond line\n\nNew paragraph';

      expect(convertToMarkdown(text, ContentFormat.PlainText)).toBe('First line\\\nsecond line\n\nNew paragraph');
    });

    it('reads Windows newlines, several blank lines and spaces at line ends as one paragraph break', () => {
      const text = '  First  \r\n \r\n\r\n\t\r\n  Second\t\r\nthird  ';

      expect(convertToMarkdown(text, ContentFormat.PlainText)).toBe('First\n\nSecond\\\nthird');
    });

    it('keeps no-break spaces, which Markdown treats as text', () => {
      const text = '  Indented ';

      expect(shownText(convertToMarkdown(text, ContentFormat.PlainText))).toBe(text);
    });

    it('converts empty or blank text to nothing', () => {
      expect(convertToMarkdown('', ContentFormat.PlainText)).toBe('');
      expect(convertToMarkdown(' \n\n \t', ContentFormat.PlainText)).toBe('');
    });

    it.each([
      ['a byte order mark', '\uFEFF- - a', String.raw`\- - a`],
      ['two of them', '\uFEFF\uFEFF# a', String.raw`\# a`],
      ['two of them on a line of their own', '\uFEFF\uFEFF\n# a', String.raw`\# a`],
      ['one after spaces and newlines', ' \r\n\uFEFF> a', String.raw`\> a`],
      ['one before spaces and newlines', '\uFEFF \n\t1. a', String.raw`1\. a`],
    ])('drops %s at the start', (_, text, markdown) => {
      expect(convertToMarkdown(text, ContentFormat.PlainText)).toBe(markdown);
    });

    it('keeps a byte order mark anywhere else', () => {
      expect(convertToMarkdown('a\uFEFF\n\uFEFFb', ContentFormat.PlainText)).toBe('a\uFEFF\\\n\uFEFFb');
    });

    it('reads text from a DataGateway that declared no content format as plain text', () => {
      expect(convertToMarkdown('# <b>Catan</b>', null)).toBe(
        convertToMarkdown('# <b>Catan</b>', ContentFormat.PlainText),
      );
      expect(shownText(convertToMarkdown('# <b>Catan</b>', null))).toBe('# <b>Catan</b>');
    });
  });

  describe('HTML', () => {
    it('converts paragraphs, emphasis and line breaks, and decodes entities', () => {
      const html = '<p>Catan is <b>great</b> &amp; <i>fun</i></p><p>Line one<br>Line two</p>';

      expect(convertToMarkdown(html, ContentFormat.Html)).toBe('Catan is **great** & *fun*\n\nLine one\\\nLine two');
    });

    it('converts lists, links and images', () => {
      const html =
        '<ul><li>One</li><li><a href="https://example.com">Two</a></li></ul><img src="https://example.com/box.png" alt="Box">';

      expect(convertToMarkdown(html, ContentFormat.Html)).toBe(
        '- One\n- [Two](https://example.com)\n\n![Box](https://example.com/box.png)',
      );
    });

    it('drops scripts, styles and comments, and keeps the text of elements Markdown has no equivalent for', () => {
      const html = '<script>alert(1)</script><style>p { color: red }</style><!-- note --><p><span>Kept</span></p>';

      expect(convertToMarkdown(html, ContentFormat.Html)).toBe('Kept');
    });

    it('reduces a link that is not http, https or mailto to its text', () => {
      const html =
        '<a href="javascript:alert(1)">Click</a> <a href="/games/1">Relative</a> <a href="mailto:a@b.c">Mail</a>';

      expect(convertToMarkdown(html, ContentFormat.Html)).toBe('Click Relative [Mail](mailto:a@b.c)');
    });

    it('shows escaped markup as text', () => {
      expect(shownText(convertToMarkdown('&lt;b&gt;not bold&lt;/b&gt; # *', ContentFormat.Html))).toBe(
        '<b>not bold</b> # *',
      );
    });

    it('drops elements left empty, which Markdown would read as a rule or a code fence', () => {
      expect(convertToMarkdown('<p><s></s></p><p>Rest of it</p>', ContentFormat.Html)).toBe('Rest of it');
      expect(
        convertToMarkdown('<p><b></b></p><ul><li></li></ul><a href="https://example.com"></a>', ContentFormat.Html),
      ).toBe('');
    });

    it('reads a protocol-relative address as https', () => {
      expect(
        convertToMarkdown(
          '<a href="//example.com">Site</a> <img src="//cdn.example/box.png" alt="Box">',
          ContentFormat.Html,
        ),
      ).toBe('[Site](https://example.com) ![Box](https://cdn.example/box.png)');
    });
  });

  describe('BBCode', () => {
    it('converts bold, italic, underline as emphasis, and strikethrough', () => {
      expect(convertToMarkdown('[b]bold[/b] [i]italic[/i] [u]underline[/u] [s]struck[/s]', ContentFormat.BBCode)).toBe(
        '**bold** *italic* *underline* ~~struck~~',
      );
    });

    it('is case-insensitive about tags', () => {
      expect(convertToMarkdown('[B]bold[/b] [URL=https://example.com]site[/Url]', ContentFormat.BBCode)).toBe(
        '**bold** [site](https://example.com)',
      );
    });

    it('converts a link with a label, and one that is only its address', () => {
      expect(convertToMarkdown('[url=https://example.com]Example[/url]', ContentFormat.BBCode)).toBe(
        '[Example](https://example.com)',
      );
      expect(convertToMarkdown('[url="https://example.com"]Quoted[/url]', ContentFormat.BBCode)).toBe(
        '[Quoted](https://example.com)',
      );
      expect(convertToMarkdown('[url]https://example.com[/url]', ContentFormat.BBCode)).toBe('<https://example.com>');
    });

    it('reduces a link that is not http, https or mailto to its text', () => {
      expect(convertToMarkdown('[url=javascript:alert(1)]Click[/url]', ContentFormat.BBCode)).toBe('Click');
    });

    it('converts quotes, and code as written', () => {
      expect(convertToMarkdown('[quote=Klaus]Trade wisely.[/quote]', ContentFormat.BBCode)).toBe('> Trade wisely.');
      expect(convertToMarkdown('Run [code][b]x[/b][/code] now', ContentFormat.BBCode)).toBe('Run `[b]x[/b]` now');
      expect(convertToMarkdown('[code]\nline one\n  line two\n[/code]', ContentFormat.BBCode)).toBe(
        '```\nline one\n  line two\n```',
      );
    });

    it('converts bulleted and numbered lists', () => {
      expect(convertToMarkdown('[list]\n[*]Wood\n[*]Brick[/*]\n[/list]', ContentFormat.BBCode)).toBe('- Wood\n- Brick');
      expect(convertToMarkdown('[list=1][*]Roll[*]Trade[/list]', ContentFormat.BBCode)).toBe('1. Roll\n2. Trade');
    });

    it('reduces any other tag to its text', () => {
      expect(convertToMarkdown('[color=red][size=4]Red[/size][/color] [b]bold[/b]', ContentFormat.BBCode)).toBe(
        'Red **bold**',
      );
    });

    it('leaves a tag that is never closed, or closed without opening, as written', () => {
      const bbcode = 'A [sic] note, an open [b]tag and [code]code, and a stray [/i] or [*]';

      expect(shownText(convertToMarkdown(bbcode, ContentFormat.BBCode))).toBe(bbcode);
    });

    it('closes the tag a closing tag names, leaving one opened inside it as written', () => {
      expect(convertToMarkdown('[b]bold [i]open[/b] after', ContentFormat.BBCode)).toBe(
        String.raw`**bold \[i\]open** after`,
      );
    });

    it('escapes its text and keeps its line breaks, as plain text', () => {
      expect(convertToMarkdown('#1 *pick*\n[b]Tom &amp; Jerry[/b]\n\nNext', ContentFormat.BBCode)).toBe(
        String.raw`\#1 \*pick\*\
**Tom \&amp; Jerry**

Next`,
      );
    });

    it('converts nothing for empty tags, rather than a rule', () => {
      expect(convertToMarkdown('[b][/b][i] [/i]', ContentFormat.BBCode)).toBe('');
    });

    it('starts the blocks it converts on lines of their own', () => {
      expect(convertToMarkdown('Before[quote]Quoted[/quote]After', ContentFormat.BBCode)).toBe(
        'Before\n\n> Quoted\n\nAfter',
      );
    });

    it('keeps a quote or list inside emphasis as text on lines of their own', () => {
      expect(convertToMarkdown('[b][list][*]One[*]Two[/list][/b]', ContentFormat.BBCode)).toBe('**One\\\nTwo**');
      expect(convertToMarkdown('[b]Note[quote]text[/quote]more[/b]', ContentFormat.BBCode)).toBe(
        '**Note\\\ntext\\\nmore**',
      );
      expect(convertToMarkdown('[i]See[list][*]One[/list]after[/i]', ContentFormat.BBCode)).toBe(
        '*See\\\nOne\\\nafter*',
      );
    });

    it('reads a link address with brackets in it whole', () => {
      const { children } = parseMarkdown(
        convertToMarkdown('[url=https://example.com/a[1]]label[/url]', ContentFormat.BBCode),
      );

      expect(children).toEqual([
        expect.objectContaining({
          type: 'paragraph',
          children: [
            expect.objectContaining({
              type: 'link',
              url: 'https://example.com/a[1]',
              children: [expect.objectContaining({ value: 'label' })],
            }),
          ],
        }),
      ]);
    });

    it('keeps only the text of a link inside a link', () => {
      expect(
        convertToMarkdown('[url=https://a.example]A [url=https://b.example]B[/url][/url]', ContentFormat.BBCode),
      ).toBe('[A B](https://a.example)');
    });

    it.each([
      ['[b]Note: [/b]text', '**Note:** text'],
      ['a[i] b[/i]', 'a *b*'],
      ['one[b] two [/b]three', 'one **two** three'],
      ['see[url=https://example.com] here [/url]now', 'see [here](https://example.com) now'],
      ['[b]line\n[/b]next', '**line**\\\nnext'],
    ])('keeps the spaces and breaks at a tag’s edges outside it: %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    it('leaves the items of a list that is never closed as written', () => {
      const bbcode = '[list][*]Wood[*]Brick';

      expect(shownText(convertToMarkdown(bbcode, ContentFormat.BBCode))).toBe(bbcode);
    });

    it.each([
      ['[h2]Free Content[/h2][p]First.[/p][p]Second.[/p]', '## Free Content\n\nFirst.\n\nSecond.'],
      ['[h1]A[/h1][h3]B[/h3]', '# A\n\n### B'],
      ['[h2][b]Bold[/b][/h2]text', '## **Bold**\n\ntext'],
      ['[h2]\nTitle\n[/h2]text', '## Title\n\ntext'],
      ['[h1]A\nB[/h1]', '# A B'],
      ['[p align="center"]Middle[/p]', 'Middle'],
      ['[list][*][p]Wood[/p][/*][*][p]Brick[/p][/*][/list]', '- Wood\n- Brick'],
      ['Before[hr][/hr]After', 'Before\n\n---\n\nAfter'],
      ['[strike]old[/strike] [spoiler]the end[/spoiler]', '~~old~~ the end'],
      ['[url="https://example.com" style=button]Site[/url]', '[Site](https://example.com)'],
      ['[url=https://example.com style=button]Site[/url]', '[Site](https://example.com)'],
    ])('converts Steam’s tags (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    // A heading is one line: a break left in one would have it written with a
    // line under it, or as a stray backslash.
    it.each([
      ['[h2][b]A\nB[/b][/h2]', '## **A B**'],
      ['[h1][url=https://example.com]A\nB[/url][/h1]', '# [A B](https://example.com)'],
      ['[h2][list][*]One[*]Two[/list][/h2]', '## One Two'],
      ['[h2]\n[/h2]text', 'text'],
      ['[h2][b] [/b]\n[/h2]', ''],
    ])('writes a heading on one line (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    it.each([
      ['[b]See[h2]Title[/h2]more[/b]', '**See\\\nTitle\\\nmore**'],
      ['[b]a[p]b[/p]c[/b]', '**a\\\nb\\\nc**'],
      ['[b]a[hr][/hr]b[/b]', '**a\\\nb**'],
    ])('keeps a block inside emphasis as text on lines of its own (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    it('keeps text put inside a rule, after it (#929)', () => {
      expect(convertToMarkdown('a[hr]b[/hr]c', ContentFormat.BBCode)).toBe('a\n\n---\n\nb\n\nc');
    });

    it.each([
      ['[img src="{STEAM_APP_IMAGE}/extras/a.avif" width="600" fromclient=1][/img]Text', 'Text'],
      ['[p][img src="{STEAM_APP_IMAGE}/extras/a.avif"][/img][b]New[/b] map[/p]', '**New** map'],
      ['[b][img]https://example.com/a.png[/img][/b]Text', 'Text'],
      ['[img src="a.png" alt="Protect your allies"][/img]', 'Protect your allies'],
      ['[img src="a.png" ALT=\'Two  words\'][/img]', 'Two  words'],
      ['[img src="a.png" alt="  "][/img]Text', 'Text'],
      ['[img src="a.png" alt="Game [2025]"][/img]', String.raw`Game \[2025\]`],
      ['[img=a.png alt="Map"][/img]T', 'Map\\\nT'],
      ['[img=a.png width=600 alt="b=c d=e" ][/img]T', 'b=c d=e\\\nT'],
      ['[img src="a.png" alt="Map ] legend"][/img]', String.raw`Map \] legend`],
      ['[img=a.png alt="Map ] legend"][/img]', String.raw`Map \] legend`],
      ['[img=a.png  width=600 alt=\'Map [ legend\' title="]" ][/img]', String.raw`Map \[ legend`],
      ['[img=a.png alt="Game [2025]"][/img]', String.raw`Game \[2025\]`],
      ['see[img src="a.png" alt="the map"][/img]below', 'see\\\nthe map\\\nbelow'],
      ['[h2][img src="a.png" alt="Banner"][/img][/h2]', '## Banner'],
      ['[h2][img src="a.png"][/img][/h2]Text', 'Text'],
      ['[list][*][img src="a.png"][/img][/*][*]Keep[/*][/list]', '- Keep'],
    ])('drops an image and keeps its alt text (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    // A space beside a break shows as nothing, and could only be written as `&#x20;`.
    it.each([
      ['see [img src="a.png" alt="the map"][/img] below', 'see\\\nthe map\\\nbelow'],
      ['[img src="a.png" alt="A"][/img] [img src="b.png" alt="B"][/img]', 'A\\\nB'],
      ['[img src="a.png" alt="A"][/img]\n\n Next', 'A\n\nNext'],
      ['[h2]see [img src="a.png" alt="the map"][/img] below[/h2]', '## see the map below'],
      ['[b]Note [quote]text[/quote] more[/b]', '**Note\\\ntext\\\nmore**'],
      ['[b]Note [/b][img src="a.png" alt="A"][/img] more', '**Note**\\\nA\\\nmore'],
    ])('drops the spaces beside a line break it adds (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    it('shows what noparse holds as written (#929)', () => {
      expect(shownText(convertToMarkdown('[noparse][b]x[/b][/noparse]', ContentFormat.BBCode))).toBe('[b]x[/b]');
      expect(shownText(convertToMarkdown('a [NOPARSE][/i][/noparse] [noparse]b', ContentFormat.BBCode))).toBe(
        'a [/i] [noparse]b',
      );
    });

    // Each raw tag remembers on its own that no closing tag follows, or an
    // unclosed `[code]` would leave a later `[noparse]` unread.
    it('reads noparse after code that is never closed (#929)', () => {
      expect(shownText(convertToMarkdown('[code] [noparse][b]x[/b][/noparse]', ContentFormat.BBCode))).toBe(
        '[code] [b]x[/b]',
      );
    });

    it.each([
      ['[url href="https://a.example"]y[/url]', '[y](https://a.example)'],
      ['[url href=www.a.example target=_blank]y[/url]', '[y](https://www.a.example)'],
      ['[url="https://a.example" href="https://b.example"]y[/url]', '[y](https://a.example)'],
    ])('takes a link’s address from its href when it has no value of its own (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    // An image is dropped, so what's in it is no address for a link around it.
    it.each([
      ['[url][img]{STEAM_APP_IMAGE}/a.png[/img][/url]', ''],
      ['a [url]\n[img]{STEAM_APP_IMAGE}/a.png[/img]\n[/url]', 'a'],
      ['[url][img alt="Logo"]{STEAM_APP_IMAGE}/a.png[/img][/url]', 'Logo'],
      ['[url]https://a.example[img]x.png[/img][/url]', '<https://a.example>'],
      ['[url=https://a.example][img]x.png[/img][/url]', '<https://a.example>'],
      ['[url=https://a.example]\n[img]x.png[/img]\n[/url]', '<https://a.example>'],
      ['[code][img]x.png[/img][/code]', '`[img]x.png[/img]`'],
    ])('takes no link address from an image (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    // The link itself goes, so an address shown in place of its label would be
    // left as text, and read aloud.
    it.each([
      '{STEAM_CLAN_IMAGE}/1/a.png',
      '"{STEAM_CLAN_IMAGE}/1/a.png"',
      '#news',
      'javascript:alert(1)',
      'steam://store/12345',
    ])('shows nothing for an image linked to %s, which is no address a link may have (#929)', (address) => {
      expect(convertToMarkdown(`a [url=${address}][img]a.png[/img][/url]`, ContentFormat.BBCode)).toBe('a');
      expect(convertToMarkdown(`[url=${address}][img alt="Logo"][/img][/url]`, ContentFormat.BBCode)).toBe('Logo');
    });

    it('doesn’t pair a stray quote in a tag with one in the text after it (#929)', () => {
      expect(convertToMarkdown('[b=x title="5]Bold[/b] says "hi" [1]', ContentFormat.BBCode)).toBe(
        String.raw`**Bold** says "hi" \[1\]`,
      );
    });

    it.each(['[Muse Plus] out now', 'a [b ] c[/b]', '[About "The Game"] read on', 'an open [img src="a.png"] tag'])(
      'leaves bracketed text that is no closed tag as written (#929): %j',
      (text) => {
        expect(shownText(convertToMarkdown(text, ContentFormat.BBCode))).toBe(text);
      },
    );

    it('numbers an olist (#929)', () => {
      expect(convertToMarkdown('[olist][*]Roll[/*][*]Trade[/*][/olist]', ContentFormat.BBCode)).toBe(
        '1. Roll\n2. Trade',
      );
    });

    it('leaves the items of an olist that is never closed as written (#929)', () => {
      const bbcode = '[olist][*]Wood[*]Brick';

      expect(shownText(convertToMarkdown(bbcode, ContentFormat.BBCode))).toBe(bbcode);
    });

    it('converts a table whose first row is headings (#929)', () => {
      const bbcode = '[table][tr][th]Mode[/th][th]Players[/th][/tr][tr][td]Co-op[/td][td]4[/td][/tr][/table]';

      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe('| Mode | Players |\n| - | - |\n| Co-op | 4 |');
    });

    it.each([
      ['[table][tr][td]Co-op[/td][td]4[/td][/tr][/table]', '| | |\n| - | - |\n| Co-op | 4 |'],
      ['[table][tr][th]Co-op[/th][td]4[/td][/tr][/table]', '| | |\n| - | - |\n| Co-op | 4 |'],
      [
        '[table]\n[tr]\n[td]A[/td]\n[/tr]\n[tr]\n[td]B[/td]\n[td]C[/td]\n[/tr]\n[/table]',
        '| | |\n| - | - |\n| A |\n| B | C |',
      ],
    ])(
      'gives a table with no heading row an empty one, so no data is announced as a heading (#929): %j',
      (bbcode, markdown) => {
        expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
      },
    );

    // GitHub's tables drop the cells a row has past the heading row's.
    it('keeps the cells of a row longer than the heading row (#929)', () => {
      const bbcode = '[table][tr][th]A[/th][/tr][tr][td]B[/td][td]C[/td][/tr][/table]';

      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe('| A | |\n| - | - |\n| B | C |');
    });

    it.each([
      ['A\nB', 'A B'],
      ['[p]A[/p][p]B[/p]', 'A B'],
      ['[p]A[/p]\n[p]B[/p]', 'A B'],
      ['[b]A\nB[/b]', '**A B**'],
      ['[h2]A[/h2][list][*]B[/list]', 'A B'],
      ['\nA\n', 'A'],
      ['[code]\na\nb\n[/code]', '`a b`'],
      ['a | b', String.raw`a \| b`],
    ])('keeps a cell holding %j on one line (#929)', (cell, written) => {
      expect(convertToMarkdown(`[table][tr][th]${cell}[/th][/tr][/table]`, ContentFormat.BBCode)).toBe(
        `| ${written} |\n| - |`,
      );
    });

    it.each([
      ['[table]Scores [b]so far[/b][tr][td]A[/td][/tr][/table]', 'Scores **so far**\n\n| |\n| - |\n| A |'],
      [
        '[table]First[tr]Second[td]A[/td]Third[/tr]Fourth[/table]',
        'First\n\nSecond\n\nThird\n\nFourth\n\n| |\n| - |\n| A |',
      ],
      ['[table][tr]Only[/tr][/table]', 'Only'],
      ['[table][tr][/tr][tr][th]A[/th][/tr][/table]', '| A |\n| - |'],
      ['[table][tr][/tr][/table]', ''],
    ])('puts text outside a table’s cells before it, and drops a row with no cells (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    it.each([
      ['[b][table]\n[tr]\n[td]A[/td]\n[td]B[/td]\n[/tr]\n[tr][td]C[/td] [td][/td][/tr]\n[/table][/b]', '**A B\\\nC**'],
      [
        '[table][tr][th][table][tr][td]A[/td][td]B[/td][/tr][tr][td]C[/td][/tr][/table][/th][/tr][/table]',
        '| A B C |\n| - |',
      ],
    ])('writes a table inside emphasis or another table as its text (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    it.each([
      ['[td][list][*]x[*]y[/list][/td]', '- x\n- y'],
      ['[td]a\n\nb[/td]', 'a\n\nb'],
      ['[tr][td][h2]A[/h2]b[/td][th]c[/th][/tr]', '## A\n\nb\n\nc'],
      ['[table][tr][td][list][*]x[*]y[/list][/td][/tr]', String.raw`\[table\]` + '\n\n- x\n- y'],
      ['[table][td][list][*]x[/list][/td][/table]', '- x'],
    ])('keeps the structure in a row or cell that is in no table (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    it.each([
      [
        '[table][tr][b][td]A[/td][td]B[/td][/b][/tr][tr][td]C[/td][/tr][/table]',
        '| | |\n| - | - |\n| **A** | **B** |\n| C |',
      ],
      ['[table][b]\n[tr]\n[th]A[/th]\n[th][/th]\n[/tr]\n[/b][/table]', '| **A** | |\n| - | - |'],
      ['[table][b][tr][i][th]A[/th][/i][th]B[/th][/tr][/b][/table]', '| **_A_** | **B** |\n| - | - |'],
      ['[table][b][i][tr][th]A[/th][/tr][/i][/b][/table]', '| **_A_** |\n| - |'],
      ['[table][b][tr][th][b]A[/b] b[/th][/tr][/b][/table]', '| **A b** |\n| - |'],
      [
        '[table][b]Scores [i]so far[/i] today[tr]by[th]A[/th][/tr][/b]end[/table]',
        '**Scores *so far* today**\n\n**by**\n\nend\n\n| **A** |\n| - |',
      ],
    ])('keeps a row or cell inside formatting in its table, and formats each cell (#929): %j', (bbcode, markdown) => {
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(markdown);
    });

    it('keeps the text of a table too uneven to write out (#929)', () => {
      const wide = `[tr]${'[td]a[/td]'.repeat(400)}[/tr]`;
      const bbcode = `[table]${wide}${'[tr][td]b[/td][/tr]'.repeat(500)}[/table]`;

      // Refused before it's built. Written out and then measured, it would come
      // to plain text all the same, after filling 200,000 cells.
      expect(() => bbcodeTree(bbcode)).toThrow('too uneven');
      // Read as plain text: its tags show as written.
      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toContain(String.raw`\[table\]`);
    });

    // The bound HTML's tables have: 24 cells, once filled out, for each row
    // and cell written.
    it('fills a table out only so far (#929)', () => {
      const table = (shortRows: number) =>
        `[table][tr]${'[td]a[/td]'.repeat(100)}[/tr]${'[tr][td]b[/td][/tr]'.repeat(shortRows)}[/table]`;

      // 4,500 cells for 4,512 allowed, then 4,600 for 4,560.
      expect(() => bbcodeTree(table(43))).not.toThrow();
      expect(() => bbcodeTree(table(44))).toThrow('too uneven');
    });

    it('reads a link address without a scheme as https', () => {
      expect(
        convertToMarkdown('[url=www.example.com]Site[/url] [url=//cdn.example]CDN[/url]', ContentFormat.BBCode),
      ).toBe('[Site](https://www.example.com) [CDN](https://cdn.example)');
    });

    it('writes formatting inside the same formatting once', () => {
      expect(convertToMarkdown('[b]a [i]b [b]c[/b][/i][/b] [i]d [u]e[/u][/i]', ContentFormat.BBCode)).toBe(
        '**a _b c_** *d e*',
      );
      expect(convertToMarkdown('[s]a [s]b[/s][/s]', ContentFormat.BBCode)).toBe('~~a b~~');
    });

    it('reads tags nested deeper than 32 as text', () => {
      const bbcode = '[i]'.repeat(40) + 'x' + '[/i]'.repeat(40);

      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toContain(String.raw`\[i\]`);
    });

    it('leaves the closing tag of one nested too deep as text, so it closes none outside it', () => {
      const bbcode = '[quote]'.repeat(32) + '[quote]inner[/quote]tail' + '[/quote]'.repeat(32);

      expect(convertToMarkdown(bbcode, ContentFormat.BBCode)).toBe(
        '> '.repeat(32) + String.raw`\[quote\]inner\[/quote\]tail`,
      );
    });
  });

  describe('Markdown', () => {
    it('keeps safe Markdown exactly as sent', () => {
      const markdown = '__Bold__ and [a link](https://example.com)\n\n* one\n* two';

      expect(convertToMarkdown(markdown, ContentFormat.Markdown)).toBe(markdown);
    });

    it('sanitizes it', () => {
      expect(convertToMarkdown('Hi <b>there</b> [x](javascript:alert(1))', ContentFormat.Markdown)).toBe('Hi there x');
    });

    it('keeps the text of a block of raw HTML, converted as HTML is', () => {
      expect(convertToMarkdown('<p>Catan is a <b>game</b></p>', ContentFormat.Markdown)).toBe('Catan is a **game**');
    });
  });

  describe('markup nested too deep to convert', () => {
    // Within 20,000 characters, so it's the nesting that fails, not the length
    // that's kept as plain text. BBCode can't nest this deep.
    it.each([
      ['HTML', ContentFormat.Html, '<i>'.repeat(6_600) + 'Deep'],
      ['Markdown with raw HTML', ContentFormat.Markdown, '**Before**\n\n<div>\n' + '<i>'.repeat(6_600) + 'Deep'],
    ])('reads %s as plain text rather than failing', (_, format, text) => {
      expect(convertToMarkdown(text, format)).toBe(plainTextToMarkdown(text));
    });
  });

  it('starts a list that HTML numbers past nine digits at the highest number Markdown allows', () => {
    expect(convertToMarkdown('<ol start="99999999999"><li>a</li><li>b</li></ol>', ContentFormat.Html)).toBe(
      '999999999. a\n999999999. b',
    );
  });

  describe('reading back what it wrote', () => {
    it('keeps HTML as plain text unless what it converts to reads back with nothing to remove', () => {
      // A list that starts at 2 can't interrupt a paragraph, so what's in
      // the code is written where it reads back as raw HTML.
      const html = '<ul><li>a<ul><li><ol start="2"><li><pre>&lt;i></pre></li></ol></li></ul></li></ul>';

      expect(convertToMarkdown(html, ContentFormat.Html)).toBe(plainTextToMarkdown(html));
      expect(shownText(convertToMarkdown(html, ContentFormat.Html))).toBe(html);
    });

    it.each([
      ['HTML', ContentFormat.Html, '<p><b>Note</b> see www.example.com[1]</p>'],
      ['BBCode', ContentFormat.BBCode, '[b]Note[/b] see www.example.com[1]'],
    ])('keeps %s with a bare address that reads back as a link', (_, format, text) => {
      expect(convertToMarkdown(text, format)).toBe(String.raw`**Note** see www\.example.com\[1\]`);
    });
  });

  it.each([
    ['HTML', ContentFormat.Html, '&#xFEFF;# a'],
    ['HTML of only a block', ContentFormat.Html, '<p>\uFEFF# a</p>'],
    ['BBCode', ContentFormat.BBCode, '\uFEFF[b][/b]\uFEFF# a'],
    ['BBCode with nothing else in its first paragraphs', ContentFormat.BBCode, '\uFEFF\n\n\uFEFF\n\n\uFEFF# a'],
    ['Markdown', ContentFormat.Markdown, '<b>\uFEFF# a'],
  ])('drops a byte order mark that %s would leave at the start', (_, format, text) => {
    expect(convertToMarkdown(text, format)).toBe(String.raw`\# a`);
  });

  it('converts a byte order mark alone to nothing', () => {
    for (const format of [ContentFormat.PlainText, ContentFormat.Html, ContentFormat.BBCode]) {
      expect(convertToMarkdown('\uFEFF', format)).toBe('');
      expect(convertToMarkdown('\uFEFF\n\n\uFEFF', format)).toBe('');
    }
  });

  // A hard break needs text before and after it on its line: at a paragraph's
  // start or end Markdown writes it as a stray backslash, or a blank line the
  // source didn't show.
  it.each([
    ['BBCode, after a byte order mark', ContentFormat.BBCode, '\uFEFF\nhello', 'hello'],
    ['BBCode, after a byte order mark and a space', ContentFormat.BBCode, '\uFEFF \nhello', 'hello'],
    ['HTML, after a byte order mark', ContentFormat.Html, '\uFEFF<br><br>hello', 'hello'],
    ['HTML, at the start', ContentFormat.Html, '<br>hello', 'hello'],
    ['HTML, at the end', ContentFormat.Html, 'hello<br>', 'hello'],
    ['HTML, at the end of a paragraph before another', ContentFormat.Html, 'a<br><p>b</p>', 'a\n\nb'],
    ['HTML, alone', ContentFormat.Html, '\uFEFF<br>', ''],
  ])('drops a line break at either end of a paragraph from %s', (_, format, text, markdown) => {
    expect(convertToMarkdown(text, format)).toBe(markdown);
  });

  it('keeps a line break between two lines', () => {
    expect(convertToMarkdown('\uFEFFa<br>b', ContentFormat.Html)).toBe('a\\\nb');
  });

  it.each([
    ['HTML', ContentFormat.Html, '<b>x</b> '],
    ['BBCode', ContentFormat.BBCode, '[b]x[/b] '],
  ])('keeps %s whose Markdown would be too costly to read back as plain text', (_, format, word) => {
    // Each bold word is written with two runs of emphasis markers.
    expect(convertToMarkdown(word.repeat(1_000), format)).toBe('**x** '.repeat(1_000).trim());
    expect(convertToMarkdown(word.repeat(1_001), format)).toBe(plainTextToMarkdown(word.repeat(1_001)));
  });

  it.each([
    ['HTML', ContentFormat.Html],
    ['BBCode', ContentFormat.BBCode],
    ['plain text', ContentFormat.PlainText],
  ])('writes the closing brackets in %s so that reading them back costs nothing', (_, format) => {
    expect(convertToMarkdown(`Note ${']'.repeat(9_000)}`, format)).toBe(`Note ${String.raw`\]`.repeat(9_000)}`);
  });

  describe('formatting too costly to write out', () => {
    it.each([
      ['HTML', ContentFormat.Html, '<b>a</b> ', '<b>a <b>b</b></b> '],
      ['BBCode', ContentFormat.BBCode, '[b]a[/b] ', '[b]a[/b][i]b[/i][s]c[/s][b]d[/b] '],
    ])(
      'keeps %s with too much tangled formatting as plain text, and any amount of plain',
      (_, format, phrase, tangled) => {
        expect(convertToMarkdown(phrase.repeat(900), format)).toBe('**a** '.repeat(900).trim());
        expect(convertToMarkdown(tangled.repeat(50), format)).not.toBe(plainTextToMarkdown(tangled.repeat(50)));
        expect(convertToMarkdown(tangled.repeat(200), format)).toBe(plainTextToMarkdown(tangled.repeat(200)));
      },
    );

    it.each([
      ['HTML', ContentFormat.Html, '<b>Card</b> <i>Action</i> - draw two<br>\n'],
      ['BBCode', ContentFormat.BBCode, '[b]Card[/b] [i]Action[/i] - draw two\n'],
    ])('converts %s that names a card and an action on each of its lines', (_, format, line) => {
      expect(convertToMarkdown(`${line.repeat(400)}End`, format)).toBe(
        `${'**Card** *Action* - draw two\\\n'.repeat(400)}End`,
      );
    });
  });

  describe('markup too long to convert', () => {
    it.each([
      ['HTML', ContentFormat.Html, '<b>Bold</b> '],
      ['BBCode', ContentFormat.BBCode, '[b]Bold[/b] '],
      ['Markdown', ContentFormat.Markdown, '**Bold** '],
    ])('reads %s longer than 20,000 characters as plain text', (_, format, markup) => {
      const atLimit = markup + 'x'.repeat(20_000 - markup.length);
      const overLimit = atLimit + 'x';

      expect(convertToMarkdown(atLimit, format)).toMatch(/^\*\*Bold\*\* x/);
      expect(shownText(convertToMarkdown(overLimit, format))).toBe(overLimit);
    });

    it('converts plain text of any length', () => {
      const text = 'line\n'.repeat(120_000);

      expect(convertToMarkdown(text, null)).toBe(Array.from({ length: 120_000 }, () => 'line').join('\\\n'));
    });
  });

  describe('time to convert', () => {
    // Each case once took time in the square of its length. Writing a paragraph
    // out searched for each line among its siblings: 8 s for 128,000 lines.
    // Trimming a long run of spaces with a regex retried it from every space:
    // 2 s for 64,000.
    //
    // For four times the length, time in proportion measures about 4, and time in
    // its square about 16.
    it.each([
      ['plain text of many lines', null, (n: number) => 'line\n'.repeat(n / 5), 40_000],
      ['plain text with a long run of spaces', null, (n: number) => 'A' + ' '.repeat(n) + 'B', 16_000],
      ['the same run on a line before another', null, (n: number) => 'A' + ' '.repeat(n) + 'B\nC', 16_000],
      [
        'BBCode with a long run of spaces in bold',
        ContentFormat.BBCode,
        (n: number) => `[b]A${' '.repeat(n)}B[/b]`,
        4_000,
      ],
      [
        'Markdown with a long run of spaces before HTML',
        ContentFormat.Markdown,
        (n: number) => `A${' '.repeat(n)}B <b>x</b>`,
        4_000,
      ],
    ])('converts %s in time in proportion to its length', (_, format, text, length) => {
      expect(growth((n) => convertToMarkdown(text(n), format), length, 4)).toBeLessThan(8);
    });

    // Read as a tree, since `convertToMarkdown` reads markup this long as
    // plain text. None of these holds a tag that closes, so a pattern that
    // tried each one again from every attribute would show.
    it.each([
      ['attributes with an open quote', (n: number) => '[a b="'.repeat(n)],
      ['attributes with no closing bracket', (n: number) => '[a b=1 '.repeat(n)],
      ['one tag with many attributes and no end', (n: number) => '[a' + ' b=1'.repeat(n)],
      ['quoted values with no closing bracket', (n: number) => '[a="x" '.repeat(n)],
      ['unclosed noparse tags', (n: number) => '[noparse]'.repeat(n)],
      ['a tag opened in each quoted value after a bare one', (n: number) => '[a=x' + ' b="[a=x"'.repeat(n)],
      ['bracketed values and pairs of brackets in turn', (n: number) => '[a=x' + ' b="[a=x"" b="]"'.repeat(n)],
      ['an open quote and bracket after a bare value', (n: number) => '[a=x b="['.repeat(n)],
      ['a bare value and many attributes', (n: number) => `[a=x${' b=1'.repeat(n)}][/a]`],
      ['a bare value and attributes that run into text', (n: number) => `[a=x${' b=1'.repeat(n)} !][/a]`],
      ['a bare value with a long run of spaces in it', (n: number) => `[a=x${' '.repeat(n)}!][/a]`],
    ])('reads BBCode of %s in time in proportion to its length (#929)', (_, text) => {
      expect(growth((n) => bbcodeTree(text(n)), 2_000, 4)).toBeLessThan(8);
    });
  });

  it('passes a missing text through', () => {
    expect(convertToMarkdown(undefined, ContentFormat.Html)).toBeUndefined();
    expect(convertToMarkdown(null, ContentFormat.Html)).toBeNull();
  });
});
