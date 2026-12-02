import type { ElementContent } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { isTooCostlyToConvert } from './html-cost';

const isCostly = (html: string) => isTooCostlyToConvert(fromHtml(html, { fragment: true }));

const repeat = (unit: string) => (count: number) => unit.repeat(count);

describe('isTooCostlyToConvert', () => {
  // Each takes the count, and how many of it are allowed.
  it.each<[string, (count: number) => string, number]>([
    ['elements of any kind nested', repeat('<div>'), 64],
    ['quotes nested', repeat('<blockquote>'), 24],
    ['lists nested', repeat('<ol>'), 24],
    ['lists and their items nested', repeat('<ul><li>'), 12],
    ['definition lists nested', repeat('<dl><dd>'), 12],
    ['strikethrough nested', repeat('<s>'), 6],
    ['links nested', repeat('<a><object>'), 6],
    ['media nested', repeat('<audio>'), 6],
    ['empty elements in a row', repeat('<span></span>'), 64],
    ['empty elements in a row in a paragraph', (count) => `<p>${'<i></i>'.repeat(count)}</p>`, 64],
    ['empty elements in a row in strong', (count) => `<b>${'<i></i>'.repeat(count)}</b>`, 63],
    ['empty elements with only spaces between', repeat('<i></i> \n'), 32],
    ['elements with only a space in them in a row', repeat('<i> </i>'), 32],
    ['elements with only a tab in them in a row', repeat('<i>\t</i>'), 32],
    ['elements with only a line end in them in a row', repeat('<i>\n</i>'), 32],
    ['elements with only a form feed in them in a row', repeat('<i>\f</i>'), 32],
    ['empty fieldsets in a row', repeat('<fieldset></fieldset>'), 64],
    ['empty multicols in a row', repeat('<multicol></multicol>'), 64],
    ['unknown elements in a row', repeat('<x-y></x-y>'), 64],
    ['links in a row with nothing in them', repeat('<a></a>'), 64],
    ['code in a row with nothing in it', repeat('<code></code>'), 64],
    ['quotations in a row with nothing in them', repeat('<q></q>'), 64],
    ['comments in a row', repeat('<!-- x -->'), 64],
    ['comments in a row in a list of options', (count) => `<select>${'<!---->'.repeat(count)}</select>`, 64],
    ['comments in a row in a hidden element', (count) => `<i hidden>${'<!---->'.repeat(count)}</i>`, 64],
    ['scripts in a row', repeat('<script>x</script>'), 64],
    ['parentheses of annotations in a row', (count) => `<ruby>${'<rp>(</rp>'.repeat(count)}`, 63],
    ['inputs in a row', repeat('<input value=x>'), 64],
    ['lists of options in a row', repeat('<select><option>x</select>'), 64],
    ['text areas in a row', repeat('<textarea>x</textarea>'), 64],
    ['frames in a row', repeat('<iframe>x</iframe>'), 64],
    ['bases in a row', repeat('<base>'), 64],
    ['hidden elements in a row', repeat('<i hidden>x</i>'), 64],
    ['bold phrases side by side, each with a line break in it', repeat('<b>x<br></b>'), 200],
    ['italic ones', repeat('<em>x<br></em>'), 200],
    ['struck-through ones', repeat('<del>x<br></del>'), 200],
    ['bold phrases side by side, each with italics in it', repeat('<b><i>x</i></b>'), 200],
    ['bold phrases side by side, each with a rule in it', repeat('<b><hr></b>'), 200],
    ['bold phrases side by side, each with an image in it', repeat('<b><img></b>'), 200],
    ['bold phrases side by side, each with a link in it', repeat('<b><a>x</a></b>'), 200],
    ['bold phrases side by side, each with a comment in it', repeat('<b>x<!----></b>'), 200],
    ['bold phrases side by side, each with two line breaks in it', repeat('<b>x<br><br></b>'), 141],
    ['bold phrases side by side in italics', (count) => `<i>${'<b>x<br></b>'.repeat(count)}</i>`, 200],
    ['bold phrases side by side in elements that leave only them', repeat('<span><b>x<br></b></span>'), 200],
    ['bold phrases with only a space between', repeat('<b>x<br></b> '), 200],
    ['bold phrases with an empty block between', repeat('<b>x<br></b><p></p>'), 200],
    ['bold phrases with a picture that is dropped between', repeat('<b>x<br></b><svg></svg>'), 200],
    [
      'bold phrases after one with many line breaks',
      (count) => `<b>${'<br>'.repeat(5_000)}</b>${'<b>x</b>'.repeat(count)}`,
      4,
    ],
  ])('allows so many %s, and no more', (_, html, allowed) => {
    expect(isCostly(html(allowed))).toBe(false);
    expect(isCostly(html(allowed + 1))).toBe(true);
  });

  it.each([
    ['text', 'x'],
    ['a no-break space', '&nbsp;'],
    ['a line break', '<br>'],
    ['a rule', '<hr>'],
    ['an image', '<img src="https://example.com/i.png">'],
  ])('ends a row with %s', (_, shown) => {
    expect(isCostly(`${'<i></i>'.repeat(64)}${shown}<i></i>`)).toBe(false);
    expect(isCostly(`${'<b>x<br></b>'.repeat(200)}${shown}<b>x<br></b>`)).toBe(false);
  });

  it.each([
    ['a paragraph', '<p>x</p>'],
    ['a heading', '<h2>x</h2>'],
    ['a list', '<ul><li>x</li></ul>'],
    ['a quote', '<blockquote>x</blockquote>'],
    ['a block of its own', '<div>x</div>'],
    ['code', '<pre>x</pre>'],
    ['a table', '<table><tr><td>x</td></tr></table>'],
    ['a hidden paragraph', '<p hidden>x</p>'],
    ['a block that formatting shows in', '<p><b>x</b></p>'],
  ])('ends a row with %s that shows something', (_, block) => {
    expect(isCostly(`${'<i></i>'.repeat(63)}${block}${'<i></i>'.repeat(63)}`)).toBe(false);
    expect(isCostly(`${'<b>x<br></b>'.repeat(199)}${block}${'<b>x<br></b>'.repeat(199)}`)).toBe(false);
  });

  it('ends a row of empty elements with the block they are in', () => {
    expect(isCostly(`<div>${'<i></i>'.repeat(64)}</div>${'<i></i>'.repeat(64)}`)).toBe(false);
  });

  it.each([
    ['a block of only empty elements', '<div><i></i></div>'],
    ['a block of only a script', '<div><script>x</script></div>'],
  ])('ends no row with %s', (_, block) => {
    expect(isCostly(`${'<b>x<br></b>'.repeat(200)}${block}<b>x<br></b>`)).toBe(true);
  });

  it.each([
    ['paragraphs', '<p></p>'],
    ['paragraphs with a line between', '<p></p>\n'],
    ['paragraphs of a no-break space', '<p>&nbsp;</p>\n'],
    ['blocks of their own', '<div></div>'],
    ['list items', '<li></li>'],
    ['rows of a table', '<tr>\n<td></td>\n<td></td>\n</tr>\n'],
    ['options', '<option></option>\n'],
    ['videos', '<video></video>'],
  ])('allows any number of empty %s', (_, block) => {
    expect(isCostly(block.repeat(400))).toBe(false);
  });

  it('allows any number of options to choose from', () => {
    expect(isCostly(`<select>\n${'<option>x</option>\n'.repeat(400)}</select>`)).toBe(false);
  });

  it.each([
    ['bold words', '<b>Title</b> '],
    ['bold words with a style', '<b><span style="color: red">Title</span></b>'],
    ['bold words with a space of their own', '<b><span> </span>Title</b>'],
    ['bold words with something that is dropped', '<b>Title<script>x</script></b>'],
    ['bold lines', '<b>Title</b> text<br>\n'],
    ['bold paragraphs', '<p><b>Title</b></p>\n'],
    ['bold items', '<li><b>Title</b></li>'],
    ['bold cells', '<tr><td><b>Title</b></td></tr>'],
    ['icons with text between', '<i class="icon"></i> Text '],
    ['a menu', '<select><option>x</option></select> x'],
    ['struck-through lines', '<s>x</s><br>'],
    ['quotes', '<blockquote>x</blockquote>'],
  ])('allows any number of %s', (_, unit) => {
    expect(isCostly(unit.repeat(600))).toBe(false);
  });

  describe('tables', () => {
    const row = (cells: number) => `<tr>${'<td>x</td>'.repeat(cells)}</tr>`;

    // Each counts its rows and cells, and the row a header may take.
    it.each<[string, (count: number) => string, number]>([
      ['columns one cell spans', (count) => `<table><tr><td colspan=${count}>x</table>`, 200],
      ['columns one header cell spans', (count) => `<table><tr><th colspan=${count}>x</table>`, 200],
      ['columns one cell spans over a row', (count) => `<table><tr><td colspan=${count}>x${row(1)}</table>`, 133],
      [
        'columns one cell spans over 20 rows',
        (count) => `<table><tr><td colspan=${count}>x${row(3).repeat(20)}</table>`,
        90,
      ],
      ['short rows below a long one', (count) => `<table>${row(400)}${row(1).repeat(count)}</table>`, 25],
      ['empty rows below a long one', (count) => `<table>${row(400)}${'<tr>'.repeat(count)}</table>`, 23],
      ['rows long cells span into', (count) => `<table>${'<tr><td rowspan=99 colspan=30>x'.repeat(count)}</table>`, 3],
    ])('allows so many %s, and no more', (_, html, allowed) => {
      expect(isCostly(html(allowed))).toBe(false);
      expect(isCostly(html(allowed + 1))).toBe(true);
    });

    it('counts a cell in every row it spans, as far as there are rows', () => {
      // With a header's row, four rows of 100 cells fill out to the 400 a short table may.
      const grouped = (rows: number, cells: number) =>
        `<table><tr>${`<td rowspan=${rows} colspan=100>x`.repeat(cells)}</tr>${row(1)}${row(1)}</table>`;

      expect(isCostly(grouped(1, 1))).toBe(false);
      expect(isCostly(grouped(2, 1))).toBe(true);
      expect(isCostly(`<table>${row(60)}<tr><td rowspan=999>x</tr>${row(60).repeat(4)}</table>`)).toBe(false);
    });

    it('refuses a table without filling it out', () => {
      expect(isCostly('<table><tr><td colspan=100000000>x</table>')).toBe(true);
      expect(isCostly(`<table>${row(400)}<tr><td colspan=-400>x</td></tr>${row(1).repeat(40)}</table>`)).toBe(true);
      expect(isCostly(`<table><tr><td colspan=-400>x${'<td>x'.repeat(400)}</tr>${row(1).repeat(40)}</table>`)).toBe(
        true,
      );
      expect(isCostly(`<table>${'<tr><td rowspan=999 colspan=999>x'.repeat(100)}</table>`)).toBe(true);
    });

    it.each([
      ['an empty table', '<table></table>'],
      ['a table of rows with no cells', `<table>${'<tr></tr>'.repeat(400)}</table>`],
      ['a title over a short table', `<table><tr><td colspan=4>x</tr>${row(4).repeat(2)}</table>`],
      ['a title over a long table', `<table><tr><td colspan=100>x</tr>${row(4).repeat(50)}</table>`],
      ['a title over every column of a short table', `<table><tr><td colspan="100%">x</tr>${row(3).repeat(2)}</table>`],
      ['a title over a hundred columns and one row', `<table><tr><td colspan=100>x</tr>${row(2)}</table>`],
      ['one cell that spans 50 columns', '<table><tr><td colspan=50>x</table>'],
      ['groups of rows', `<table>${`<tr><td rowspan=3>x${'<td>x'.repeat(3)}${row(3)}${row(3)}`.repeat(60)}</table>`],
      ['a span of nothing', '<table><tr><td colspan=0 rowspan=x>x</table>'],
      ['a blank score sheet', `<table>${`<tr>\n${'<td></td>\n'.repeat(10)}</tr>\n`.repeat(107)}</table>`],
      ['rows of a table in a table', `<table><tr><td><table>${row(400)}${row(1).repeat(60)}</table></table>`],
    ])('allows %s', (_, html) => {
      expect(isCostly(html)).toBe(false);
    });
  });

  describe('lists of options', () => {
    const list = (options: string) => `<datalist id=x>${options}</datalist>`;
    const fields = (count: number, field = '<input list=x>') => `${field} and `.repeat(count);

    const several = '<input list=x multiple>';

    it.each<[string, (length: number) => string]>([
      ["an option's text", (length) => `<option>${'a'.repeat(length)}`],
      ["an option's text with spaces", (length) => `<option>${'a '.repeat(length / 2)}`],
      ["an option's value", (length) => `<option value="${'a'.repeat(length)}">`],
      ["an option's label", (length) => `<option label="${'a'.repeat(length)}">`],
      ['text in formatting in an option', (length) => `<optgroup><option><b>${'a'.repeat(length)}</b></optgroup>`],
      ['the longest option', (length) => `<option>a<option>${'a'.repeat(length)}<option>a`],
      ['an option in formatting in another', (length) => `<option>a<b><option label="${'a'.repeat(length - 1)}">`],
    ])('counts %s once for each field that names a list', (_, options) => {
      expect(isCostly(list(options(1_000)) + fields(20))).toBe(false);
      expect(isCostly(list(options(1_000)) + fields(21))).toBe(true);
      expect(isCostly(fields(21) + list(options(1_000)))).toBe(true);
      expect(isCostly(`<p>${fields(21)}</p><div>${list(options(1_000))}</div>`)).toBe(true);
    });

    it('allows one field 20,000 characters of an option, and no more', () => {
      expect(isCostly(list(`<option>${'a'.repeat(20_000)}`) + fields(1))).toBe(false);
      expect(isCostly(list(`<option>${'a'.repeat(20_001)}`) + fields(1))).toBe(true);
    });

    // The converter shows a field's own value, or its placeholder if it has none, and reads no list for it.
    it.each([
      ['a value', '<input list=x value=Paris>', false],
      ['a placeholder', '<input list=x placeholder=Paris>', false],
      ['a value of spaces', '<input list=x value="  ">', true],
      ['a value of spaces and a placeholder', '<input list=x value="  " placeholder=Paris>', true],
    ])('counts a field with %s only if it shows an option', (_, field, counted) => {
      expect(isCostly(list(`<option>${'a'.repeat(1_000)}`) + fields(21, field))).toBe(counted);
    });

    it('counts the longest option of any list, whichever list a field names', () => {
      const lists = list(`<option>${'a'.repeat(1_000)}`) + '<datalist id=y><option>a</datalist>';

      expect(isCostly(lists + fields(20, '<input list=y>'))).toBe(false);
      expect(isCostly(lists + fields(21, '<input list=y>'))).toBe(true);
    });

    it('counts every option for a field that takes several, and one for any other', () => {
      const options = '<option>aaaa'.repeat(250);

      expect(isCostly(list(options) + fields(700))).toBe(false);
      expect(isCostly(list(options) + fields(20, several))).toBe(false);
      expect(isCostly(list(options) + fields(21, several))).toBe(true);
      expect(isCostly(list(options) + fields(19, several) + fields(250))).toBe(false);
      expect(isCostly(list(options) + fields(19, several) + fields(251))).toBe(true);
    });

    it.each([
      ['a field that names no list', '<input>'],
      ['a field with a list of nothing', '<input list>'],
      ['a field that takes several and names no list', '<input multiple>'],
      ['an element that is no field', '<b list=x>a</b>'],
      ['a menu of its own options', '<select><option>a</select>'],
      ['a list no field names', ''],
    ])('counts no text for %s', (_, field) => {
      expect(isCostly(list(`<option>${'a'.repeat(15_000)}`) + fields(100, field))).toBe(false);
    });

    it('counts no text of a list that is in none of its options', () => {
      expect(isCostly(list(`${'a'.repeat(15_000)}<option>a`) + fields(100) + fields(1, several))).toBe(false);
    });

    it("counts no option of a menu, which is no field's list", () => {
      expect(isCostly(`<select id=x><option>${'a'.repeat(15_000)}</select>${fields(100)}`)).toBe(false);
    });

    it('counts no field inside a list, which is dropped with it', () => {
      expect(isCostly(list(`<option>${'a'.repeat(1_000)}${'<input list=x>a'.repeat(60)}`))).toBe(false);
      expect(isCostly(list(`<option>${'a'.repeat(1_000)}${`${several}a`.repeat(60)}`))).toBe(false);
    });

    it('allows any number of fields a list of short options', () => {
      const places = Array.from({ length: 250 }, (_, index) => `<option value="Place ${index}">`).join('');

      expect(isCostly(list(places) + '<p>From <input list=x> to <input list=x></p>'.repeat(300))).toBe(false);
    });
  });

  it('counts no element as nested in one it is beside', () => {
    expect(isCostly('<blockquote>x</blockquote>'.repeat(300))).toBe(false);
    expect(isCostly('<div>x</div>'.repeat(300))).toBe(false);
    expect(isCostly('<s>x</s>y'.repeat(300))).toBe(false);
  });

  it('decides on HTML nested too deep to recurse into', () => {
    let children: ElementContent[] = [];
    for (let depth = 0; depth < 100_000; depth++) {
      children = [{ type: 'element', tagName: 'div', properties: {}, children }];
    }

    expect(isTooCostlyToConvert({ type: 'root', children })).toBe(true);
  });
});
