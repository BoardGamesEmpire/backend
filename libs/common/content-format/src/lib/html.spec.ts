import { htmlTree } from './html';
import { serializeMarkdown } from './markdown';
import { plainTextToMarkdown } from './plain-text';

const convert = (html: string) => serializeMarkdown(htmlTree(html));

describe('htmlTree', () => {
  it('reads HTML that would take too long to convert as plain text', () => {
    const html = '<blockquote>'.repeat(25) + '<b>x</b>';

    expect(convert(html)).toBe(plainTextToMarkdown(html));
  });

  it.each([
    ['unclosed fonts', '<font>Title '.repeat(26), 'Title '.repeat(26).trim()],
    [
      'bold opened again where it was meant to be closed',
      '<b>Title<b><br>'.repeat(13),
      String.raw`${'**Titl&#x65;**\\\n'.repeat(12)}**Title**${'*'.repeat(48)}`,
    ],
    [
      'formatting ending in a line break',
      '<p><b>Title<br></b></p><p>Text <i>in <b>bold<br><br></b></i>',
      '**Title**\n\nText *in __bold__*',
    ],
    ['bold starting with a line break', '<p><b><br>Title</b> text</p>', '**Title** text'],
    ['a line break in bold left empty', 'Text<br><b><br></b>', 'Text'],
    ['a list three levels deep', '<ul><li>a<ul><li>b<ul><li>c</ul></ul></ul>', '- a\n  - b\n    - c'],
    ['a heading in a summary', '<details><summary><h3>Title</h3></summary>Text</details>', '### Title\n\nText'],
    [
      'a picture in a sentence',
      '<p>Roll <picture><source srcset="x.webp"><img src="https://example.com/i.png" alt="a die"></picture>, then go.',
      'Roll ![a die](https://example.com/i.png), then go.',
    ],
    [
      'a video with a link to its transcript',
      '<video src="https://example.com/v">See <a href="https://example.com/t">the transcript</a>.</video>',
      'See [the transcript](https://example.com/t).',
    ],
    ['many lines', 'A line<br>'.repeat(800), Array(800).fill('A line').join('\\\n')],
    [
      'a blank table',
      `<table>${`<tr>${'<td></td>'.repeat(3)}</tr>\n`.repeat(200)}</table>`,
      `| | | |\n| - | - | - |${'\n| | | |'.repeat(200)}`,
    ],
    [
      'a title over a table',
      '<table><tr><td colspan="2">Title</td></tr><tr><td>a</td><td>b</td></tr></table>',
      '| | |\n| - | - |\n| Title | |\n| a | b |',
    ],
    [
      'empty paragraphs',
      '<p>a</p>' + '<p></p>\n<p>&nbsp;</p>\n'.repeat(200) + '<p>b</p>',
      `a\n\n${'\u00A0\n\n'.repeat(200)}b`,
    ],
    ['bold words', '<b>Wood</b> <b>Brick</b> '.repeat(200), '**Wood** **Brick** '.repeat(200).trim()],
    [
      'a card in a link',
      '<a href="https://e.co"><div><h3>Card</h3><p>Text</p></div></a>',
      '### [Card](https://e.co)\n\n[Text](https://e.co)',
    ],
    ['a block in a heading', '<h2><p>Title</p></h2><p>Text', '## Title\n\nText'],
    [
      'a title over every column of a table',
      '<table><tr><td colspan="100%">Title</td></tr><tr><td>a</td><td>b</td></tr></table>',
      `|${' |'.repeat(100)}\n|${' - |'.repeat(100)}\n| Title |${' |'.repeat(99)}\n| a | b |${' |'.repeat(98)}`,
    ],
    [
      'fields with a list of options',
      '<datalist id="games"><option value="Catan"><option value="Azul"></datalist>' +
        '<p>First <input list="games">, then <input list="games" value="Azul">.</p>',
      'First Catan, then Azul.',
    ],
    ['formatting inside the same formatting', '<b>a <i>b</i></b>', '**a _b_**'],
  ])('converts %s', (_, html, markdown) => {
    expect(convert(html)).toBe(markdown);
  });
});
