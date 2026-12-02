import type { Nodes } from 'mdast';
import { isTooCostlyToParse } from './cost';
import { parseMarkdown } from './markdown';
import { plainTextToMarkdown } from './plain-text';
import { sanitizeMarkdown } from './sanitize';

/** Every address in the Markdown a reader could follow or load, and whether any raw HTML is left. */
function reachable(markdown: string): { html: boolean; urls: string[] } {
  const urls: string[] = [];
  let html = false;

  const visit = (node: Nodes) => {
    if (node.type === 'html') {
      html = true;
    }

    if (node.type === 'link' || node.type === 'image' || node.type === 'definition') {
      urls.push(node.url);
    }

    if ('children' in node) {
      node.children.forEach(visit);
    }
  };

  visit(parseMarkdown(markdown));

  return { urls, html };
}

/** How many of each kind of formatting the Markdown reads as. */
function formattingIn(markdown: string): Record<string, number> {
  const counts: Record<string, number> = {};

  const visit = (node: Nodes) => {
    if (node.type === 'delete' || node.type === 'emphasis' || node.type === 'strong') {
      counts[node.type] = (counts[node.type] ?? 0) + 1;
    }

    if ('children' in node) {
      node.children.forEach(visit);
    }
  };

  visit(parseMarkdown(markdown));

  return counts;
}

describe('sanitizeMarkdown', () => {
  it('returns Markdown with nothing unsafe in it exactly as given', () => {
    const markdown = [
      '# Catan',
      '',
      '__Trade__, _build_ and ~~win~~. See [the rules](https://example.com/rules "Rules") or <https://example.com>.',
      '',
      '* [ ] task',
      '+ [mail us](mailto:hello@example.com)',
      '',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '![Box](http://example.com/box.png)',
      '',
      'A footnote[^1] and [a reference][rules].',
      '',
      '[^1]: The note.',
      '[rules]: https://example.com/rules',
    ].join('\n');

    expect(sanitizeMarkdown(markdown)).toBe(markdown);
  });

  it('strips inline raw HTML and keeps the text between its tags', () => {
    expect(sanitizeMarkdown('Hi <b onclick="x()">there</b><img src=x onerror=alert(1)>!')).toBe('Hi there!');
  });

  it('strips a block of raw HTML, script, comments and all, and a paragraph that held only HTML', () => {
    expect(sanitizeMarkdown('Before\n\n<div>\n<script>alert(1)</script>\n</div>\n\nAfter')).toBe('Before\n\nAfter');
    expect(sanitizeMarkdown('<!-- hidden -->\nShown')).toBe('Shown');
    expect(sanitizeMarkdown('Before\n\n<b></b>\n\nAfter')).toBe('Before\n\nAfter');
  });

  it('keeps the text of a block of raw HTML, with its links sanitized', () => {
    const markdown =
      'Intro\n<div align="center">\nSome **important** <a href="javascript:x">text</a>\n</div>\nMore\n\nLast';

    // The div is a block of its own, so what follows it in the HTML is too.
    expect(sanitizeMarkdown(markdown)).toBe(String.raw`Intro

Some \*\*important\*\* text

More

Last`);
  });

  it('keeps the inline content of a block of raw HTML a paragraph of its own', () => {
    expect(sanitizeMarkdown('First\n\n<span>\nSecond\n</span>\n\n<i>\nThird\n</i>')).toBe('First\n\nSecond\n\n*Third*');
    expect(sanitizeMarkdown('<span>a</span><span>b</span>\n\n<i>\n# x\n</i>')).toBe(String.raw`ab

*# x*`);
  });

  it('joins the text either side of inline HTML it removes, with no character references', () => {
    expect(sanitizeMarkdown('para\n<span>\nhello <b>w</b>\n</span>\nnext')).toBe('para\nhello w\nnext');
    expect(sanitizeMarkdown('para\n<span>')).toBe('para');
  });

  it('moves the spaces beside what it removes out of emphasis and table cells', () => {
    expect(sanitizeMarkdown('*<img src=x> a* and **b <img src=x>**')).toBe('*a* and **b**');
    expect(sanitizeMarkdown('| a |\n| - |\n| <img src=x> q |')).toBe('| a |\n| - |\n| q |');
  });

  describe('Markdown too costly to parse', () => {
    it('keeps Markdown longer than 20,000 characters as plain text', () => {
      const atLimit = '**Bold** ' + 'x'.repeat(20_000 - 9);
      const overLimit = atLimit + 'x';

      expect(sanitizeMarkdown(atLimit)).toBe(atLimit);
      expect(sanitizeMarkdown(overLimit)).toBe(plainTextToMarkdown(overLimit));
    });

    it('keeps Markdown with more than 2,000 runs of emphasis markers as plain text', () => {
      // Matching them takes time that grows with the square of their number.
      const atLimit = '~a'.repeat(2_000);
      const overLimit = atLimit + '~';

      expect(sanitizeMarkdown(atLimit)).toBe(atLimit);
      expect(sanitizeMarkdown(overLimit)).toBe(plainTextToMarkdown(overLimit));
    });

    it('counts a marker a backslash escapes as text, and one after an escaped backslash as a marker', () => {
      const escaped = String.raw`\~a`.repeat(2_001);
      const afterEscapedBackslash = String.raw`\\~a`.repeat(2_001);

      expect(sanitizeMarkdown(escaped)).toBe(escaped);
      expect(sanitizeMarkdown(afterEscapedBackslash)).toBe(plainTextToMarkdown(afterEscapedBackslash));
    });

    it('counts a run once for every two of its markers', () => {
      const nested = (markers: number, character = '*') =>
        `${character.repeat(markers / 2)}x${character.repeat(markers / 2)}`;

      expect(isTooCostlyToParse(nested(4_000))).toBe(false);
      expect(isTooCostlyToParse(nested(4_004))).toBe(true);
      expect(isTooCostlyToParse(nested(4_004, '_'))).toBe(true);
      expect(isTooCostlyToParse(nested(4_004, '~'))).toBe(true);
      expect(isTooCostlyToParse('***x'.repeat(1_000))).toBe(false);
      expect(isTooCostlyToParse('***x'.repeat(1_001))).toBe(true);
    });

    it('counts each marker in a row of different ones', () => {
      expect(isTooCostlyToParse('*_'.repeat(1_000) + 'x')).toBe(false);
      expect(isTooCostlyToParse('*_'.repeat(1_001) + 'x')).toBe(true);
    });

    it('counts a run with a space or a line end on both sides once, however long', () => {
      const line = '*'.repeat(80);

      expect(sanitizeMarkdown(`${line}\r\n`.repeat(100))).toBe(`${line}\r\n`.repeat(100));
      expect(isTooCostlyToParse(`Name ${'_'.repeat(80)} `.repeat(100))).toBe(false);
      expect(isTooCostlyToParse(`Name: ${'_'.repeat(80)}. `.repeat(100))).toBe(true);
      expect(isTooCostlyToParse('x * '.repeat(2_000))).toBe(false);
      expect(isTooCostlyToParse('x * '.repeat(2_001))).toBe(true);
    });

    it('counts no underscores inside a word, where they start and end nothing', () => {
      expect(isTooCostlyToParse('snake_case '.repeat(1_800))).toBe(false);
      expect(isTooCostlyToParse('a_b'.repeat(6_000))).toBe(false);
      expect(isTooCostlyToParse('é__1'.repeat(4_000))).toBe(false);
      expect(isTooCostlyToParse(`a${'_'.repeat(19_000)}b`)).toBe(false);
    });

    it.each([
      ['at the start of a word', ' _a'],
      ['at the end of a word', 'a_ '],
      ['at the start of a line', '\n_a'],
      ['before punctuation', 'a_.'],
      ['after punctuation', '._a'],
      ['before a symbol', 'a_+'],
      ['after a symbol', '+_a'],
      ['after a character that is read as a symbol', '\u0000_a'],
      ['after an escaped backslash', String.raw`\\_a`],
      ['beside a character that is read as a symbol', 'a_\u0000'],
      ['in a row of them that ends a word', 'a___ '],
    ])('counts underscores %s', (_, text) => {
      // Three of them in a row are matched two at a time.
      const allowed = text.includes('___') ? 1_000 : 2_000;

      expect(isTooCostlyToParse(text.repeat(allowed))).toBe(false);
      expect(isTooCostlyToParse(text.repeat(allowed + 1))).toBe(true);
    });

    it('counts asterisks and tildes inside a word', () => {
      expect(isTooCostlyToParse('a*b'.repeat(2_001))).toBe(true);
      expect(isTooCostlyToParse('a~b'.repeat(2_001))).toBe(true);
    });

    describe('closing brackets', () => {
      const brackets = (count: number) => ']'.repeat(count);

      it('keeps Markdown whose closing brackets count for more than 1,000,000 as plain text', () => {
        // Each counts the punctuation up to it: 1 + 2 + … + 1,413 is 998,991.
        expect(sanitizeMarkdown(brackets(1_413))).toBe(brackets(1_413));
        expect(sanitizeMarkdown(brackets(1_414))).toBe(plainTextToMarkdown(brackets(1_414)));
      });

      it.each([
        ['punctuation', '!', 1],
        ['an escaped character', String.raw`\!`, 2],
        ['an escaped closing bracket', String.raw`\]`, 2],
        ['a backslash and a letter', String.raw`\a`, 1],
        ['a backtick', '` `` ', 9],
        ['code', '`a` ', 6],
        ['code that holds brackets', '`[` ', 7],
        ['a tag', '<b>', 3],
        ['a closing tag', '</h1>', 3],
        ['a line end', 'a\n', 3],
        ['a carriage return and a newline', 'a\r\n', 3],
      ])('counts %s before them', (_, text, pieces) => {
        // The 100 count for 5,050 themselves, and for each piece before them once each.
        const allowed = Math.floor((1_000_000 - 5_050) / 100 / pieces);

        expect(isTooCostlyToParse(text.repeat(allowed) + brackets(100))).toBe(false);
        expect(isTooCostlyToParse(text.repeat(allowed + 1) + brackets(100))).toBe(true);
      });

      it('counts no letters or spaces before them', () => {
        expect(isTooCostlyToParse('a '.repeat(9_000) + brackets(1_413))).toBe(false);
      });

      it.each([
        ['code', '`', '`', 1_410],
        ['code between longer runs of backticks', '````', '````', 1_401],
      ])('counts them in %s', (_, before, after, allowed) => {
        expect(isTooCostlyToParse(before + brackets(allowed) + after)).toBe(false);
        expect(isTooCostlyToParse(before + brackets(allowed + 1) + after)).toBe(true);
      });

      it.each([
        '[x] ',
        '[x]\t',
        '[x]\n',
        'a[x] ',
        'a[i][j] ',
        'a@b[x] ',
        'ftp://a[x] ',
        String.raw`http\://a[x] `,
        String.raw`http:\//a[x] `,
        String.raw`www\.a[x] `,
        '[[x]] ',
        '[ ][x][ ][o]\n',
        '"[x]", ',
        '([x]) ',
        '**[x](https://example.com)**: a\n',
        '![x](https://example.com/x.png) ',
        '|[x](https://example.com)|2|\n',
        '| **[x](https://example.com)** | 2 |\n',
        '- [x](https://example.com)\n',
        '- [ ] `x`\n',
        '[x](https://example.com)<br>\n',
        '[x](https://example.com)<BR/>\n',
        '[x](https://example.com)</h1>\n',
      ])('counts nothing before an opening bracket: %j', (text) => {
        expect(isTooCostlyToParse(text.repeat(Math.floor(20_000 / text.length)).slice(0, 19_000))).toBe(false);
      });

      it.each<[string, (count: number) => string, number]>([
        ['in a word with http:// before it', (count) => 'http://a[x] '.repeat(count), 631],
        ['in a word with HTTPS:// before it', (count) => 'HTTPS://a[x] '.repeat(count), 631],
        ['in a word with www. before it', (count) => 'www.a[x] '.repeat(count), 815],
        ['in a word with WWW. before it', (count) => 'WWW.a[x] '.repeat(count), 815],
        ['after a backslash', (count) => String.raw`\[x] `.repeat(count), 815],
        ['after a backtick in its paragraph', (count) => '`' + ' [x]'.repeat(count), 998],
        ['after a < in its paragraph', (count) => '<' + ' [x]'.repeat(count), 999],
        ['after a tag with an attribute in its paragraph', (count) => '<a b>' + ' [x]'.repeat(count), 998],
      ])('counts what is before an opening bracket %s', (_, text, allowed) => {
        expect(isTooCostlyToParse(text(allowed))).toBe(false);
        expect(isTooCostlyToParse(text(allowed + 1))).toBe(true);
      });

      describe('code', () => {
        const after = (code: string) => (count: number) => code + ' [x]'.repeat(count);

        it.each([
          ['code', '`a` [x] '],
          ['code between longer runs of backticks', '``a`b`` [x] '],
          ['code that holds a bracket', '`a[i]` and a[i] = b[j]. '],
          ['code that holds a <', '`a < b` and `List<T>` [x] '],
          ['code in each cell of a row', '| `C01` | `C02` | [Card](https://example.com/c) |\n'],
          ['code and a link in each item', '1. Run `npm i`, then see [the docs](https://example.com/d).\n'],
          ['code and a link on each line of a quote', '> Use `foo`, see [the guide](https://example.com/g).\n'],
          ['code and a reference', '`a` [the guide][g] [x] '],
          ['code and a footnote', '`a` as noted[^1] [x] '],
          ['escaped backticks', String.raw`\`a\` [x] `],
        ])('counts nothing before an opening bracket after %s', (_, text) => {
          expect(isTooCostlyToParse(text.repeat(Math.floor(19_000 / text.length)))).toBe(false);
        });

        it.each<[string, (count: number) => string]>([
          ['with no partner on its line', after('`a\nb`')],
          ['with a partner of another length', after('`a``')],
          ['with a partner past a |', after('`a|b`')],
          ['with a backslash before its partner', after('`a\\`')],
          ['after a backslash and a backtick', after('\\``a`')],
          ["after a link's title", after('[a](u "t") `b`')],
          ['after a link with spaces in its address', after('[a](<u v>) `b`')],
          ['after a link whose end is on another line', after('[a](u\n) `b`')],
          ["on a line after a link's title", after('[a](u "t")\n`b`')],
          ['after a reference whose label holds a backtick', after('[a][`] `b` `')],
          ['after a definition', after('[a]: u `b`')],
          ['after a footnote whose label holds a backtick', after('[^`] `b` `')],
          ['after a web address that holds a backtick', after('www.a/` `b` `')],
          ['after an unclear <', after('<a b="c"> `b`')],
        ])('counts on past an opening bracket after code %s', (_, text) => {
          expect(isTooCostlyToParse(text(900))).toBe(false);
          expect(isTooCostlyToParse(text(1_100))).toBe(true);
        });

        it('trusts code again from where the count starts again', () => {
          expect(isTooCostlyToParse('[a](u "t")\n\n`b`' + ' [x]'.repeat(4_000))).toBe(false);
          expect(isTooCostlyToParse('`a\n- `b`' + ' [x]'.repeat(4_000))).toBe(false);
        });

        it('counts a closing bracket in code all the same', () => {
          expect(isTooCostlyToParse('`' + brackets(1_410) + '`')).toBe(false);
          expect(isTooCostlyToParse('`' + brackets(1_411) + '`')).toBe(true);
        });
      });

      it('counts an opening bracket outside what may be an address', () => {
        expect(isTooCostlyToParse('[x]www.a '.repeat(2_200))).toBe(false);
        expect(isTooCostlyToParse('www.a [x] '.repeat(2_000))).toBe(false);
        expect(isTooCostlyToParse('www.a\t[x] '.repeat(2_000))).toBe(false);
      });

      it.each([
        ['www.', String.raw`www.a\] `, 815],
        ['http://', String.raw`http://\] `, 631],
      ])('counts a closing bracket after a backslash in a word with %s before it', (_, text, allowed) => {
        expect(isTooCostlyToParse(text.repeat(allowed))).toBe(false);
        expect(isTooCostlyToParse(text.repeat(allowed + 1))).toBe(true);
      });

      it.each([
        String.raw`a\] `,
        String.raw`a@\] `,
        String.raw`ftp://\] `,
        String.raw`http\://\] `,
        String.raw`www\.a\] `,
      ])('counts no closing bracket after a backslash in any other word: %j', (text) => {
        expect(isTooCostlyToParse(text.repeat(Math.floor(20_000 / text.length)))).toBe(false);
      });

      it('counts each paragraph apart, and adds them up', () => {
        const paragraphs = (between: string, count: number) => brackets(999) + between + brackets(count);

        expect(isTooCostlyToParse(paragraphs('\n \t\n', 999))).toBe(false);
        expect(isTooCostlyToParse(paragraphs('\r\n\r\n', 999))).toBe(false);
        expect(isTooCostlyToParse(paragraphs('\n\n', 1_001))).toBe(true);
        expect(isTooCostlyToParse(paragraphs('\na\n', 999))).toBe(true);
        expect(isTooCostlyToParse(paragraphs('\r\n', 999))).toBe(true);
        expect(isTooCostlyToParse('`<\n\n' + '[x] '.repeat(2_000))).toBe(false);
      });

      describe('lines with no blank line between', () => {
        const lines = (between: string, count: number) => brackets(999) + between + brackets(count);

        it.each([
          ['a list item', '\n- '],
          ['a list item with a star, after three spaces', '\n   * '],
          ['a list item with a plus and a tab', '\n+\t'],
          ['a heading', '\n# '],
          ['a heading of the sixth level', '\n###### '],
          ['a heading with a tab after its marker', '\n#\t'],
          ['a heading with nothing in it', '\n#\n'],
          ['a fence of code', '\n```\n'],
          ['a fence that names its code', '\n```js\n'],
          ['a fence after three spaces', '\n   ```\n'],
          ['a fence of tildes, whatever follows them', '\n~~~ `a` ~\n'],
        ])('counts apart what follows a line that starts %s', (_, between) => {
          expect(isTooCostlyToParse(lines(between, 990))).toBe(false);
          expect(isTooCostlyToParse(lines(between, 1_001))).toBe(true);
        });

        it.each([
          ['a list item indented as code is', '\n    - '],
          ['a list item after a tab', '\n\t- '],
          ['a list item with nothing in it', '\n* \n'],
          ['a bullet with no space after it', '\n-'],
          ['a numbered list item', '\n2. '],
          ['a numbered list item that starts at one', '\n1. '],
          ['a heading with no space after it', '\n#'],
          ['a heading of a seventh level', '\n####### '],
          ['a heading indented as code is', '\n    # '],
          ['a fence indented as code is', '\n    ```\n'],
          ['a fence of tildes indented as code is', '\n    ~~~\n'],
          ['two backticks', '\n``\n'],
          ['two tildes', '\n~~\n'],
          ['a fence with a backtick after it', '\n``` `\n'],
          ['a quote', '\n> '],
          ['a row of a table', '\n| '],
        ])('counts on past a line that starts %s', (_, between) => {
          expect(isTooCostlyToParse(lines(between, 500))).toBe(true);
        });

        describe('what is in a fence of code', () => {
          const many = brackets(5_000);

          it.each([
            ['at the start', '```\n' + many + '\n```'],
            ['that names its code', '```js\n' + many + '\n```'],
            ['of tildes', '~~~ `a`\n' + many + '\n~~~'],
            ['after a blank line', 'a\n\n```\n' + many + '\n```\nb'],
            ['after a line of spaces', 'a\n \t\n```\n' + many + '\n```'],
            ['after another fence', '```\na\n```\n```\n' + many + '\n```'],
            ['with no closing fence', '```\n' + many + '\n\n' + many],
            ['closed by a longer fence', '```\n' + many + '\n`````'],
            ['closed by a fence after three spaces', '```\n' + many + '\n   ```  '],
            ['past a shorter fence', '````\n```\n' + many + '\n````'],
            ['past a fence of the other kind', '~~~\n```\n' + many + '\n~~~'],
            ['past a fence with text after it', '```\n``` a\n' + many + '\n```'],
            ['past a fence indented as code is', '```\n    ```\n' + many + '\n```'],
            ['past a blank line', '```\n\n' + many + '\n```'],
          ])('is not counted, in a fence %s', (_, markdown) => {
            expect(isTooCostlyToParse(markdown)).toBe(false);
          });

          it.each([
            ['after its closing fence', '```\n```\n' + many],
            ['after a closing fence that three spaces indent', '```\n   ```\n' + many],
            ['after a closing fence with spaces after it', '```\n```  \n' + many],
            ['after a closing fence with a tab after it', '~~~\n~~~\t\n' + many],
            ['in what two backticks start', '``\n' + many + '\n``'],
            ['in what two tildes start', '~~\n' + many + '\n~~'],
            ['after a longer closing fence', '```\n`````\n' + many],
            ['in a fence that follows no blank line', 'a\n```\n' + many + '\n```'],
            ['in an indented fence', ' ```\n' + many + '\n ```'],
            ['in a fence in a list item', '- ```\n  ' + many + '\n  ```'],
            ['in a fence in a quote', '> ```\n> ' + many + '\n> ```'],
            ['in a fence after a byte order mark', '\uFEFF```\n' + many + '\n```'],
            ['in a fence whose name holds a backtick', '``` `\n' + many + '\n```'],
            ['after an indented fence, whatever it closed', ' ```\n ```\n\n```\n' + many + '\n```'],
            ['after three backticks in a line of text', 'a ``` b\n\n```\n' + many + '\n```'],
            ['after three tildes in a quote', '> ~~~\n\n```\n' + many + '\n```'],
            ['where a <pre> may be open', '<pre>\n\n```\n' + many + '\n```'],
            ['where a script may be open', 'a <SCRIPT>\n\n```\n' + many + '\n```'],
            ['where a style may be open', '<style>\n\n```\n' + many + '\n```'],
            ['where a text area may be open', '<textarea>\n\n```\n' + many + '\n```'],
            ['where a comment may be open', '<!--\n\n```\n' + many + '\n```'],
            ['where an instruction may be open', '<?a\n\n```\n' + many + '\n```'],
            ['where a declaration may be open', '```\n```\n<!A\n\n```\n' + many + '\n```'],
          ])('is counted %s', (_, markdown) => {
            expect(isTooCostlyToParse(markdown)).toBe(true);
          });

          it.each([
            ['code with a backtick and an index on each line', '```\n' + '`a[i]`\n'.repeat(2_500) + '```'],
            ['a script with a backtick on each line', '```sh\n' + 'x=`ls ${a[0]}\n'.repeat(1_300) + '```'],
            ['a sample of Markdown', '```md\n' + '| `a | [b](c "d") | [^e]: ]]\n'.repeat(600) + '```'],
          ])('returns %s as given', (_, markdown) => {
            expect(markdown.length).toBeLessThan(20_000);
            expect(sanitizeMarkdown(markdown)).toBe(markdown);
          });
        });

        it('counts nothing on a line that opens or closes a fence of code', () => {
          expect(isTooCostlyToParse('~~~' + brackets(5_000))).toBe(false);
          expect(isTooCostlyToParse('```' + brackets(5_000))).toBe(false);
          expect(isTooCostlyToParse('   ```' + brackets(5_000))).toBe(false);
          expect(isTooCostlyToParse('    ```' + brackets(5_000))).toBe(true);
        });

        it.each([
          ['a board drawn in a fence of code', '```\n' + '[ ][x][ ][o][ ][ ][x][ ]\n'.repeat(700) + '```'],
          ['code in a fence that reads from lists', '```js\n' + 'const a = b[i][j] + c[k];\n'.repeat(700) + '```'],
          [
            'JSON in a fence',
            '```json\n' + '  { "name": "Card", "cost": [1, 2], "tags": ["a", "b"] },\n'.repeat(330) + '```',
          ],
          ['a tight list of links in bold', '- **[Card](https://example.com/a)**: text\n'.repeat(450)],
          ['a tight list of links in parentheses', '- Draw two cards ([rule](https://example.com/a)).\n'.repeat(390)],
          ['a tight list of images', '- ![Wood](https://example.com/w.png) Wood\n'.repeat(450)],
          ['a table of links', '|Card|Cost|\n|-|-|\n' + '|[Card](https://example.com/a)|2|\n'.repeat(550)],
          [
            'a table of links in bold',
            '| Card | Cost |\n| - | - |\n' + '| **[Card](https://example.com/a)** | 2 |\n'.repeat(450),
          ],
        ])('returns %s as given', (_, markdown) => {
          expect(markdown.length).toBeLessThan(20_000);
          expect(sanitizeMarkdown(markdown)).toBe(markdown);
        });

        it('keeps a tight list with brackets in its text, written out again', () => {
          const item = (text: string) => `- ${text} costs 2 wood.\n`;
          const markdown = item('[[Card Name]]').repeat(550) + '\nSee <b>the rules</b>.';

          expect(sanitizeMarkdown(markdown)).toBe(item(String.raw`\[\[Card Name\]\]`).repeat(550) + '\nSee the rules.');
        });
      });
    });

    describe('what plain text is written as', () => {
      /** Text of what Markdown reads as syntax and what it doesn't, the same for a seed each time. */
      const soup = (seed: number, length: number): string => {
        const markers = ['[', ']', '](', '[x]', '[^a]: ', '*', '_', '~~', '`', '<', '<b>', '&amp;', '\\', '|'];
        const blocks = ['# ', '- ', '> ', '1. ', '+ ', '---', '\n', '\n\n', '    ', '\t'];
        const words = [' ', 'a', '1', 'é', 'word ', 'a_b', 'www.a.co/[', 'http://a.co/]', 'HTTP://a.co ', 'a@b.co'];
        const pieces = [...markers, ...blocks, ...words, '!', '(', ')', ':', '"', '$', '=', '\uFEFF'];
        let state = seed;
        let text = '';

        while (text.length < length) {
          state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
          text += pieces[Math.floor(state / 65_536) % pieces.length];
        }

        return text.slice(0, length);
      };

      it.each([
        ['references to a definition', '[a][1] '.repeat(499) + '\n\n[1]: https://x.com'],
        ['indexes', 'a[1][2] '.repeat(408)],
        ['words in brackets', '[x] '.repeat(816)],
        ['lines that start with a word in brackets', '[a] b\n'.repeat(577)],
        ['empty brackets', '[]'.repeat(816)],
        ['closing brackets', ']'.repeat(1_414)],
        ['closing brackets after words', 'a '.repeat(2_000) + ']'.repeat(4_000)],
        ['emphasis markers', '*_~'.repeat(1_300)],
        ['list items', '- a\n'.repeat(2_400)],
        ['quotes in quotes', '> '.repeat(4_000)],
        ['footnote definitions', '[^a]: b\n'.repeat(1_100)],
        ['web addresses in brackets', '[http://a.co/b] [www.a.co] '.repeat(350)],
        ['backslashes before brackets', String.raw`\[x\] `.repeat(1_600)],
        ['underscores in words', 'snake_case a_b_c '.repeat(1_000)],
      ])('keeps %s within the bounds', (_, text) => {
        const markdown = plainTextToMarkdown(text);

        expect(markdown.length).toBeLessThanOrEqual(20_000);
        expect(isTooCostlyToParse(markdown)).toBe(false);
        expect(sanitizeMarkdown(markdown)).toBe(markdown);
      });

      it('keeps text of up to 10,000 characters within the bounds, with no NUL character in it', () => {
        for (let seed = 1; seed <= 60; seed++) {
          const markdown = plainTextToMarkdown(soup(seed, 10_000 - seed * 150));

          expect(markdown.length).toBeLessThanOrEqual(20_000);
          expect(isTooCostlyToParse(markdown)).toBe(false);
        }
      });

      it('keeps longer text within the bounds unless it is written with more than 20,000 characters', () => {
        for (let seed = 1; seed <= 30; seed++) {
          const markdown = plainTextToMarkdown(soup(seed, 20_000 - seed * 300));

          expect(markdown.length > 20_000 || !isTooCostlyToParse(markdown)).toBe(true);
        }

        expect(isTooCostlyToParse(plainTextToMarkdown('a '.repeat(9_999)))).toBe(false);
        expect(isTooCostlyToParse(plainTextToMarkdown(']'.repeat(10_001)))).toBe(true);
      });
    });

    describe("what may be a link's address and title", () => {
      const unclosed = (count: number, unit = '[](a ') => unit.repeat(count);

      it('keeps Markdown as plain text where reading on from each `](` comes to more than 1,000,000', () => {
        // Each reads to the end, with no `)` to stop at: 632 of five characters come to 999,508.
        expect(sanitizeMarkdown(unclosed(632))).toBe(unclosed(632));
        expect(sanitizeMarkdown(unclosed(633))).toBe(plainTextToMarkdown(unclosed(633)));
      });

      it.each([
        ['an address', '[a](https://example.com/a) '],
        ['an address and a title in parentheses', '[a](b (c)) '],
        ['an address with parentheses in it', '[a](b(c)d) '],
        ['an image', '![a](b) '],
        ['a `(` with no `]` before it', '[a] (b '],
        ['a `](` after a backslash', String.raw`[a\](b `],
        ['a `(` after a backslash', String.raw`[a]\(b `],
      ])('counts next to nothing for %s', (_, text) => {
        expect(isTooCostlyToParse(text.repeat(Math.floor(19_000 / text.length)))).toBe(false);
      });

      it.each([
        ['a `)` after a backslash', String.raw`[](a\) `],
        ['a `)` after two backslashes and a third', String.raw`[](a\\\) `],
        ['a `]` in the way', '[](a] '],
        ['line ends', '[](a\n'],
        ['line ends after a carriage return', '[](a\r\n'],
        ['carriage returns', '[](a\r'],
        ['a `"` in the way', '[](a "b" '],
      ])('reads on past %s', (_, unit) => {
        expect(isTooCostlyToParse(unclosed(400, unit))).toBe(false);
        expect(isTooCostlyToParse(unclosed(700, unit))).toBe(true);
      });

      it.each([
        ['a `)`', ')'],
        ['a `)` after two backslashes', String.raw`\\)`],
        ['a blank line', '\n\n'],
        ['a line of spaces', '\n \t\n'],
        ['a blank line after a carriage return', '\r\n\r\n'],
      ])('reads no further than %s', (_, end) => {
        // Each run of 100 comes to 25,150, and 39 runs to 980,850.
        expect(isTooCostlyToParse((unclosed(100) + end).repeat(39))).toBe(false);
        expect(isTooCostlyToParse((unclosed(110) + end).repeat(36))).toBe(true);
      });

      it('counts the characters from each `](` to where its run of lines ends', () => {
        // A hundred at the start of 10,099 characters: 100 × 10,099, less the 9,900 that they are in from the start.
        expect(isTooCostlyToParse(']('.repeat(100) + 'a'.repeat(9_899))).toBe(false);
        expect(isTooCostlyToParse(']('.repeat(100) + 'a'.repeat(9_900))).toBe(true);
      });

      it('adds up what each run of lines comes to', () => {
        expect(isTooCostlyToParse((unclosed(300) + '\n\n').repeat(4))).toBe(false);
        expect(isTooCostlyToParse((unclosed(300) + '\n\n').repeat(5))).toBe(true);
      });
    });

    it('keeps Markdown with more than 32 containers opened on one line as plain text', () => {
      const atLimit = '- '.repeat(32) + 'x';
      const overLimit = '- '.repeat(33) + 'x';

      expect(isTooCostlyToParse(atLimit)).toBe(false);
      expect(sanitizeMarkdown(atLimit)).toBe(atLimit);
      expect(sanitizeMarkdown(overLimit)).toBe(plainTextToMarkdown(overLimit));
    });

    it.each(['> ', '>', '* ', '+ ', '-\t', '1. ', '1) ', '12. ', '123456789) ', '\t- ', '> - '])(
      'counts %j as a container',
      (marker) => {
        expect(isTooCostlyToParse(marker.repeat(33) + 'x')).toBe(true);
      },
    );

    it('counts footnote definitions as containers', () => {
      expect(isTooCostlyToParse('[^a]: '.repeat(32) + 'x')).toBe(false);
      expect(isTooCostlyToParse('[^a]: '.repeat(33) + 'x')).toBe(true);
      expect(isTooCostlyToParse('[^a]:'.repeat(33) + 'x')).toBe(true);
      expect(isTooCostlyToParse('- [^a]: '.repeat(17) + 'x')).toBe(true);
      expect(isTooCostlyToParse(String.raw`[^\]]: `.repeat(33) + 'x')).toBe(true);
    });

    it('counts the containers a line is indented past as nesting', () => {
      const nested = (levels: number) =>
        Array.from({ length: levels }, (_, level) => '  '.repeat(level) + '- x').join('\n');
      const tabbed = '- '.repeat(32) + 'x\n' + '\t'.repeat(16) + '- x';

      expect(sanitizeMarkdown(nested(32))).toBe(nested(32));
      expect(sanitizeMarkdown(nested(33))).toBe(plainTextToMarkdown(nested(33)));
      expect(isTooCostlyToParse(tabbed)).toBe(true);
    });

    it('counts footnote definitions nested on one line as held open by the next line it is indented to', () => {
      expect(isTooCostlyToParse('[^a]: '.repeat(31) + 'x\n    > y')).toBe(false);
      expect(isTooCostlyToParse('[^a]: '.repeat(31) + 'x\n    > > y')).toBe(true);
      expect(isTooCostlyToParse('[^a]: '.repeat(31) + 'x\n   > > y')).toBe(false);
    });

    it('counts footnote definitions indented under another as nested in it', () => {
      expect(isTooCostlyToParse('[^a]: x\n' + '    [^b]: y\n'.repeat(31))).toBe(false);
      expect(isTooCostlyToParse('[^a]: x\n' + '    [^b]: y\n'.repeat(32))).toBe(true);
    });

    it('counts indentation after a quote marker, but not the space that belongs to the marker', () => {
      const nested = (items: number) =>
        Array.from({ length: items }, (_, level) => '> ' + '  '.repeat(level) + '- x').join('\n');

      // The quote is a container too.
      expect(sanitizeMarkdown(nested(31))).toBe(nested(31));
      expect(isTooCostlyToParse(nested(32))).toBe(true);
      expect(isTooCostlyToParse(('> '.repeat(20) + '- '.repeat(12) + 'x\n').repeat(2))).toBe(false);
    });

    it('does not count the indentation of a line with no marker', () => {
      expect(isTooCostlyToParse('- x\n'.repeat(40) + '\n' + ' '.repeat(80) + 'x')).toBe(false);
    });

    it('counts a tab of indentation as four columns, and two columns as a list item', () => {
      const listThen = (line: string) => '- '.repeat(32) + 'x\n' + line;

      expect(isTooCostlyToParse(listThen('\t'.repeat(15) + ' - x'))).toBe(false);
      expect(isTooCostlyToParse(listThen('\t'.repeat(15) + '  - x'))).toBe(false);
      expect(isTooCostlyToParse(listThen('\t'.repeat(16) + '- x'))).toBe(true);
      expect(isTooCostlyToParse(listThen(' '.repeat(63) + '- x'))).toBe(false);
      expect(isTooCostlyToParse(listThen(' '.repeat(64) + '- x'))).toBe(true);
    });

    it("counts a marker at a line's end", () => {
      expect(isTooCostlyToParse('> - '.repeat(16) + '-')).toBe(true);
    });

    it('keeps footnotes one to a line beside an indented list, however many there are', () => {
      const footnotes = Array.from({ length: 60 }, (_, index) => `[^${index}]: Note.`).join('\n');
      const markdown = `${footnotes}\n\n- a\n    - b\n        - c`;

      expect(sanitizeMarkdown(markdown)).toBe(markdown);
    });

    it('does not count an indented line as nested deeper than there are containers', () => {
      expect(isTooCostlyToParse('> Quoted\n\n' + ' '.repeat(90) + '- Someone')).toBe(false);
    });

    it('keeps Markdown with more than 2,000 containers in all as plain text', () => {
      const lines = (containers: number) => ('> '.repeat(4) + 'x\n').repeat(containers / 4);

      expect(isTooCostlyToParse(lines(2_000))).toBe(false);
      expect(isTooCostlyToParse(lines(2_000) + '> x')).toBe(true);
    });

    it('keeps Markdown with more than 2,000 lines from its first container as plain text', () => {
      const lines = (count: number) => Array.from({ length: count }, () => 'x').join('\n');

      expect(isTooCostlyToParse(lines(2_001))).toBe(false);
      expect(isTooCostlyToParse(`${lines(2_001)}\n\n- x`)).toBe(false);
      expect(isTooCostlyToParse('- x\n' + lines(1_999))).toBe(false);
      expect(isTooCostlyToParse('- x\n' + lines(2_000))).toBe(true);
      expect(isTooCostlyToParse('- x' + '\n'.repeat(2_000) + 'x')).toBe(true);
      expect(isTooCostlyToParse('- x\r\n' + lines(1_999).replaceAll('\n', '\r\n'))).toBe(false);
    });

    it.each(['\n', '\r\n', '\r'])('does not count a line ending of %j at the end as a line', (ending) => {
      const lines = (count: number) => Array.from({ length: count }, () => '- x').join(ending);

      expect(isTooCostlyToParse(lines(2_000) + ending)).toBe(false);
      expect(isTooCostlyToParse(lines(2_000) + ending + ending)).toBe(true);
    });

    describe('in a fence of code', () => {
      const deep = '> '.repeat(33) + 'x';

      it('counts no containers where it is certain that the fence is', () => {
        const sample = 'Quotes:\n\n```md\n' + deep + '\n```\n\nThe end.';

        expect(sanitizeMarkdown(sample)).toBe(sample);
        expect(isTooCostlyToParse('```md\n' + '> x\n'.repeat(2_001) + '```')).toBe(false);
        expect(isTooCostlyToParse('- x\n\n```\n' + 'x\n'.repeat(2_100) + '```')).toBe(false);
      });

      it.each([
        ['that follows no blank line', '- a\n```\n' + deep + '\n```'],
        ['in a quote', '> ```\n' + deep + '\n```'],
        ['after a fence in a list item', '- ```\n  ```\n\n```\n' + deep + '\n```'],
        ['where a <pre> may be open', '<pre>\n\n```\n' + deep + '\n```'],
      ])('counts the containers in a fence %s', (_, markdown) => {
        expect(isTooCostlyToParse(markdown)).toBe(true);
      });
    });

    it('does not count a hyphen inside a line', () => {
      expect(isTooCostlyToParse('a - b '.repeat(500))).toBe(false);
    });

    it('counts past a carriage return', () => {
      expect(isTooCostlyToParse('a\r' + '- '.repeat(33) + 'x')).toBe(true);
    });

    it('counts past a byte order mark, which the parser skips', () => {
      expect(isTooCostlyToParse('\uFEFF' + '- '.repeat(33) + 'x')).toBe(true);
    });

    it.each(['- ', '-', '* '])('does not count a thematic break of %j as containers', (marker) => {
      const thematicBreak = marker.repeat(40).trim();

      expect(sanitizeMarkdown(thematicBreak)).toBe(thematicBreak);
    });

    it('counts a row of markers that is not a thematic break', () => {
      expect(isTooCostlyToParse('+ '.repeat(40))).toBe(true);
      expect(isTooCostlyToParse('- * '.repeat(20))).toBe(true);
      expect(isTooCostlyToParse('- -\n'.repeat(1_001))).toBe(true);
    });
  });

  describe('formatting too costly to write out again', () => {
    const nested = (depth: number) => `${'**'.repeat(depth)}a${'**'.repeat(depth)}`;

    it('keeps Markdown with too much tangled formatting as plain text', () => {
      expect(sanitizeMarkdown(`<b>${nested(27)}`)).not.toBe(plainTextToMarkdown(`<b>${nested(27)}`));
      expect(sanitizeMarkdown(`<b>${nested(28)}`)).toBe(plainTextToMarkdown(`<b>${nested(28)}`));
    });

    it.each([
      ['struck-through words', '~~a~~ '],
      ['bold words', '**a** '],
      ['a bold and an italic word a line', '**Card** *Action* - draw two\\\n'],
      ['a bold word a line', '**Card** draw two  \n'],
      ['bold italics', '**_a_** '],
      ['a bold phrase with italics', '**a _b_** '],
      ['bold and italics side by side', '**a**_b_ '],
    ])('keeps a paragraph of %s, however many', (_, phrase) => {
      const markdown = phrase.repeat(400);
      const sanitized = sanitizeMarkdown(`${markdown}<b>`);

      expect(sanitized).not.toMatch(/\\[*~]/);
      expect(formattingIn(sanitized)).toEqual(formattingIn(markdown));
    });

    it('keeps Markdown that is returned as given, however tangled its formatting', () => {
      expect(sanitizeMarkdown(nested(60))).toBe(nested(60));
    });
  });

  it('reads a block of raw HTML that would take too long to convert as plain text, and nothing else', () => {
    const html = (depth: number) => '<blockquote>'.repeat(depth) + 'x' + '</blockquote>'.repeat(depth);

    expect(sanitizeMarkdown(`Before\n\n${html(24)}\n\n**After**`)).toBe(`Before\n\n${'> '.repeat(24)}x\n\n**After**`);
    expect(sanitizeMarkdown(`Before\n\n${html(25)}\n\n**After**`)).toBe(
      `Before\n\n${plainTextToMarkdown(html(25))}\n\n**After**`,
    );
  });

  it('drops emphasis left empty, which would otherwise read as a code fence', () => {
    expect(sanitizeMarkdown('~~<b></b>~~\n\nRest of it')).toBe('Rest of it');
    expect(sanitizeMarkdown('[<b></b>](https://example.com) and more')).toBe('and more');
  });

  it('keeps Markdown whose raw HTML nests too deep to read as plain text', () => {
    const markdown = '**Before**\n\n<div>\n' + '<i>'.repeat(6_600) + 'Deep';

    expect(sanitizeMarkdown(markdown)).toBe(plainTextToMarkdown(markdown));
  });

  it.each([
    ['javascript:', '[Click](javascript:alert(1))'],
    ['upper-case JAVASCRIPT:', '[Click](JAVASCRIPT:alert(1))'],
    ['an entity-encoded tab inside the scheme', '[Click](java&#x09;script:alert(1))'],
    ['a tab inside the scheme', '[Click](<java\tscript:alert(1)>)'],
    ['data:', '[Click](data:text/html,<script>alert(1)</script>)'],
    ['vbscript:', '[Click](vbscript:msgbox)'],
    ['a relative address', '[Click](/admin)'],
    ['a fragment', '[Click](#top)'],
    ['an address with no host', '[Click](https://)'],
  ])('reduces a link to %s to its text', (_, markdown) => {
    expect(sanitizeMarkdown(markdown)).toBe('Click');
  });

  it('keeps the formatting inside a link it removes', () => {
    expect(sanitizeMarkdown('[**Bold** click](javascript:alert(1))')).toBe('**Bold** click');
  });

  it('reduces an autolink to an unsafe address to its text', () => {
    const { urls, html } = reachable(sanitizeMarkdown('<javascript:alert(1)>'));

    expect(urls).toEqual([]);
    expect(html).toBe(false);
  });

  it('reduces an image with an unsafe address to its alt text, or to nothing', () => {
    expect(sanitizeMarkdown('Look: ![Box art](javascript:alert(1)) ![](data:image/png;base64,AAAA)')).toBe(
      'Look: Box art',
    );
  });

  it('reduces references to an unsafe definition to their text, and removes the definition', () => {
    const markdown = '[Click][evil] and ![Pic][evil]\n\n[evil]: javascript:alert(1)\n[evil]: https://example.com';

    expect(sanitizeMarkdown(markdown)).toBe('Click and Pic\n\n[evil]: https://example.com');
  });

  it('keeps references to a safe definition, even when a later one for the same name is unsafe', () => {
    const markdown = '[Click][site]\n\n[site]: https://example.com\n[site]: javascript:alert(1)';

    expect(sanitizeMarkdown(markdown)).toBe('[Click][site]\n\n[site]: https://example.com');
  });

  it('never leaves removed markup forming a new link', () => {
    // With the HTML gone, `[text]` and `(javascript:…)` would meet.
    const { urls } = reachable(sanitizeMarkdown('[text]<span>(javascript:alert(1))'));

    expect(urls).toEqual([]);
  });

  it.each([
    'Hi <b>there</b> [x](javascript:alert(1))',
    '[text]<span>(javascript:alert(1))',
    '<javascript:alert(1)>',
    '[a][b]\n\n[b]: javascript:x\n\n<div>\n\n[c](vbscript:y)\n\n</div>',
    '* <i>one</i>\n* [two](data:x)\n\n> <script>\n> alert(1)\n> </script>',
    '`<b>code is text</b>` and <b>this is not</b>',
  ])('leaves nothing for a second pass to remove: %j', (markdown) => {
    const once = sanitizeMarkdown(markdown);

    expect(sanitizeMarkdown(once)).toBe(once);
    expect(reachable(once).html).toBe(false);
    expect(reachable(once).urls.every((url) => /^(https?|mailto):/.test(url))).toBe(true);
  });

  describe('numbered lists it writes out again', () => {
    it.each([
      ['counts up from where a list starts', '5. a <b>\n1. b\n1. c', '5. a\n6. b\n7. c'],
      ['counts up to the highest number Markdown allows', '999999998. a <b>\n1. b', '999999998. a\n999999999. b'],
      [
        'gives every item the first number when the last would pass it',
        '999999999. a <b>\n1. b',
        '999999999. a\n999999999. b',
      ],
      [
        'counts up in a list nested in one that would pass it',
        '999999999. a <b>\n           1. x\n           1. y\n1. b',
        '999999999. a\n           1. x\n           2. y\n999999999. b',
      ],
    ])('%s', (_, markdown, written) => {
      expect(sanitizeMarkdown(markdown)).toBe(written);
      expect(sanitizeMarkdown(markdown, { orNull: true })).toBe(written);
    });
  });

  describe('reading back what it wrote', () => {
    /**
     * A fence of code in a numbered list that starts at 2, in a list right
     * after text. A list that starts at 2 can't interrupt a paragraph, so
     * with the comment between them gone, what's written reads back as text,
     * and what was in the fence is no longer code.
     */
    const inCodeAfterText = (line: string) => `- a\n  <!-- b -->\n  - 2. \`\`\`\n       ${line}\n       \`\`\``;

    it.each([
      ['a reference before a colon', '[a]<b>: u:x\n\n[a]: https://example.com'],
      ['an image reference before a colon', '![a]<b>\n\n[b]<b>: u:x\n\n[b]: https://example.com'],
      ['a link whose text holds code', '<b>[`a]: u:x`][b]\n\n[b]: https://example.com'],
      ['a link whose text starts like a footnote', '<b>[^a`]: <i>`](https://example.com)'],
      ['a reference whose text starts like a footnote', 'a\n<b>[^a`]: ![c](u:x)`][b]\n\n[b]: https://example.com'],
      ['a label with a blank line', '<b>\n\n[a&#10;&#10;b &lt;i>]: https://example.com'],
      ['a title with a blank line', '<b>\n\n[a]: https://example.com "b&#10;&#10;c <i>"'],
      ['HTML in code in a list right after text', inCodeAfterText('<i>')],
      ['a link in code in a list right after text', inCodeAfterText('[c](u:x)')],
      ['an image in code in a list right after text', inCodeAfterText('![c](u:x)')],
      ['an address in code in a list right after text', inCodeAfterText('<ab:c>')],
      ['an address that holds another', inCodeAfterText('<ab:https://example.com:99999>')],
      ['a bare address in code', inCodeAfterText('[`https://example.com:99999`](https://example.com:99999)')],
      ['a bare address with other text', inCodeAfterText('[c](https://example.com:99999)')],
      ['a bare address with a title', inCodeAfterText('[https://example.com:99999](https://example.com:99999 "c")')],
      ['a bare address and other text', inCodeAfterText('[https://example.com:99999*c*](https://example.com:99999)')],
      ['a definition in code in a list right after text', inCodeAfterText('\n       [c]: u:x')],
    ])('keeps Markdown as plain text unless it reads back with nothing to remove: %s', (_, markdown) => {
      const sanitized = sanitizeMarkdown(markdown);

      expect(sanitized).toBe(plainTextToMarkdown(markdown));
      expect(reachable(sanitized).html).toBe(false);
      expect(reachable(sanitized).urls.filter((url) => !/^https:\/\/example\.com/.test(url))).toEqual([]);
    });

    it.each([
      ['see www.example.com[1]', String.raw`see www\.example.com\[1\]`],
      ['http://example.com:99999', String.raw`http\://example.com:99999`],
      ['HTTPS://example.com:99999/*a*', String.raw`HTTPS\://example.com:99999/\*a\*`],
      ['<http://example.com:99999>', String.raw`http\://example.com:99999`],
      [String.raw`xmpp:a\@example.com`, String.raw`xmpp:a\@example.com`],
      ['<xmpp:a@example.com>', String.raw`xmpp:a\@example.com`],
    ])('keeps Markdown with a bare address that it reads back as a link: %s', (address, written) => {
      expect(sanitizeMarkdown(`**Note** <b>${address}`)).toBe(`**Note** ${written}`);
      expect(reachable(written).urls).toHaveLength(1);
    });

    it.each(['a@example.com', 'mailto:a@example.com', 'https://example.com', 'www.example.com'])(
      'keeps Markdown with a bare address a link may have: %s',
      (address) => {
        const { urls } = reachable(sanitizeMarkdown(`**Note** <b>${address}`));

        expect(urls).toHaveLength(1);
        expect(urls[0]).toMatch(/^(http:\/\/|https:\/\/|mailto:)/);
        expect(sanitizeMarkdown(`**Note** <b>${address}`)).toMatch(/^\*\*Note\*\* /);
      },
    );

    it('keeps Markdown as plain text when what it wrote is too costly to parse', () => {
      const markdown = '<b>' + '[ '.repeat(9_000);

      expect(sanitizeMarkdown(markdown)).toBe(plainTextToMarkdown(markdown));
    });

    it('keeps a table with one long cell a table', () => {
      const table = [
        '| a | b |',
        '| - | - |',
        `| ${'x'.repeat(1_000)} | y |`,
        ...Array.from({ length: 40 }, () => '| c<br> | d |'),
      ];

      expect(sanitizeMarkdown(table.join('\n'))).toBe(table.join('\n').replaceAll('<br>', ''));
    });
  });

  describe('asked for null rather than plain text', () => {
    const sanitize = (markdown: string) => sanitizeMarkdown(markdown, { orNull: true });

    it.each([
      ['too long', 'a'.repeat(20_001)],
      ['too costly to parse', ']'.repeat(2_000)],
      ['too costly to write out', `<b>${'**'.repeat(40)}a${'**'.repeat(40)}`],
      ['too long once written out', `|a|b|\n|-|-|\n${'|1|2|\n'.repeat(2_900)}\n[a](/b)`],
      ['not read back as sanitized', '[a]<b>: u:x\n\n[a]: https://example.com'],
      ['nested too deep to read', `<div>\n${'<i>'.repeat(6_600)}a`],
    ])('gives null for Markdown that is %s', (_, markdown) => {
      expect(sanitize(markdown)).toBeNull();
      expect(sanitizeMarkdown(markdown)).toBe(plainTextToMarkdown(markdown));
    });

    it('gives Markdown it can keep', () => {
      expect(sanitize('**a**')).toBe('**a**');
      expect(sanitize('**a** <b>')).toBe('**a**');
      expect(sanitize('<b>')).toBe('');
    });
  });

  it('passes a missing description through', () => {
    expect(sanitizeMarkdown(undefined)).toBeUndefined();
    expect(sanitizeMarkdown(null)).toBeNull();
  });

  it('drops a byte order mark that what it removed leaves at the start', () => {
    expect(sanitizeMarkdown('<b>\uFEFF# a')).toBe(String.raw`\# a`);
    expect(sanitizeMarkdown('<b>\uFEFF\uFEFF- a')).toBe(String.raw`\- a`);
    expect(sanitizeMarkdown('<b>\uFEFF- a\nb\n===')).toBe('\\- a\nb\n=');
    expect(sanitizeMarkdown('a <b>\uFEFF# b')).toBe('a \uFEFF# b');
    expect(sanitizeMarkdown('> <b>\uFEFF# a')).toBe('> \uFEFF# a');
  });

  it('keeps a byte order mark in Markdown with nothing to remove', () => {
    expect(sanitizeMarkdown('\uFEFF# a')).toBe('\uFEFF# a');
  });
});
