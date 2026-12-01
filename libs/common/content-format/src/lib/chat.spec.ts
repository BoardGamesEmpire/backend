import type { BlockContent, Nodes, Root } from 'mdast';
import { cleanChatTree, holdsOnlyChat } from './chat';
import { parseMarkdown, serializeMarkdown } from './markdown';
import { sanitizeTree } from './sanitize';

/** A message as it would be stored: exactly as sent when cleaning it changed nothing. */
function clean(markdown: string): string {
  const tree = parseMarkdown(markdown);
  return cleanChatTree(tree) ? serializeMarkdown(tree) : markdown;
}

/** Every node under `parent`, and how many lists and quotes each is inside. */
function nodesUnder(parent: Nodes, depth = 0): { depth: number; node: Nodes }[] {
  const children: readonly Nodes[] = 'children' in parent ? parent.children : [];

  return children.flatMap((node) => {
    const inside = node.type === 'list' || node.type === 'blockquote' ? depth + 1 : depth;
    return [{ node, depth: inside }, ...nodesUnder(node, inside)];
  });
}

/** The text a reader is shown, with nothing for where it breaks. */
function shownText(tree: Root): string {
  return nodesUnder(tree)
    .map(({ node }) => ('value' in node ? node.value : ''))
    .join('')
    .replace(/\s/g, '');
}

/**
 * The nodes a chat message may hold, written out here rather than taken from
 * chat.ts, so that changing what a message may hold changes a test too.
 * chat-markdown.spec.ts checks what it stores with `holdsOnlyChat`, which
 * this file holds to the list.
 */
const ALLOWED: ReadonlySet<string> = new Set([
  'blockquote',
  'break',
  'code',
  'definition',
  'delete',
  'emphasis',
  'inlineCode',
  'link',
  'linkReference',
  'list',
  'listItem',
  'paragraph',
  'strong',
  'text',
]);

/** The text of each link that has any, and the address it leads to. A link inside another is part of its text. */
function links(tree: Root): string[][] {
  const addresses = new Map<string, string>();
  for (const { node } of nodesUnder(tree)) {
    if (node.type === 'definition' && !addresses.has(node.identifier)) {
      addresses.set(node.identifier, node.url);
    }
  }

  const linksUnder = (parent: Nodes): string[][] => {
    if (parent.type === 'link' || parent.type === 'linkReference') {
      const text = nodesUnder(parent).map(({ node }) => ('value' in node ? node.value : 'alt' in node ? node.alt : ''));
      const address = parent.type === 'link' ? parent.url : addresses.get(parent.identifier);
      return /\S/.test(text.join('')) ? [[text.join('').replace(/\s/g, ''), address ?? 'none']] : [];
    }

    return 'children' in parent ? parent.children.flatMap(linksUnder) : [];
  };

  return linksUnder(tree);
}

const IMAGE = '![p](https://t.example/x.png)';
const NO_ALT = '![](https://t.example/x.png)';

const UNCHANGED = [
  '**b** *i* ~~s~~ [a](https://x.com) `c`',
  '__b__ _i_ and **a**__b__',
  'a\nb\\\nc',
  '> a',
  '- - - - x',
  '> - > 1. x',
  '- a\n- b\n\n1. c\n2. d',
  '- a\n\n  b\n\n- c',
  '```js\nconst a = 1;\n```',
  '[a][site], [site][] and [site]\n\n[site]: https://x.com "Title"',
  '> [site]: https://x.com\n>\n> [site]: b c',
  'https://x.com and <https://y.com>',
  '3 < 4 & 5 | 6',
  'Cleaned already: \\# a, 1\\. b, \\[x] c',
  '**a **b** c** and ~~a ~~b~~ c~~',
  '- a\n  - b\n\n    c',
  '7. a\n8. b',
];

const REDUCED: [description: string, markdown: string, cleaned: string][] = [
  ['an image to its alt text', `a ${IMAGE} b`, 'a p b'],
  ['an image without alt text to nothing', NO_ALT, ''],
  ['an image reference to its alt text', '![p][i]\n\n[i]: https://t.example/x.png', 'p'],
  ['an image reference whose definition comes first', '[i]: https://t.example/x.png\n\na ![p][i]', 'a p'],
  ['an image in a link to the link of its alt text', `[${IMAGE}](https://x.com)`, '[p](https://x.com)'],
  ['an image without alt text in a link, and the link', `a [${NO_ALT}](https://x.com)`, 'a'],
  ['an image in a link in a heading', `# [${IMAGE}](https://x.com)`, '[p](https://x.com)'],
  ['an image in emphasis', `**a ${IMAGE}** b`, '**a p** b'],
  ['emphasis its image leaves empty', `a *${NO_ALT}* b`, 'a  b'],
  ['a space beside an image out of the emphasis it ends', `**a ${NO_ALT}**, b`, '**a** , b'],

  ['a heading to a paragraph', '# Title', 'Title'],
  ['an underlined heading of two lines', 'a\nb\n===\n\nc', 'a\nb\n\nc'],
  ['a heading in a quote', '> # a\n> b', '> a\n>\n> b'],
  ['a heading in a list item', '- # a\n- b', '- a\n- b'],
  ['a heading in a loose list, which stays loose', '- # a\n\n  b', '- a\n\n  b'],

  ['a table to a paragraph for each row', '|a|b|\n|-|-|\n|1|2|', 'a b\n\n1 2'],
  ['an empty cell to nothing', `|a||${NO_ALT}|c|\n|-|-|-|-|\n|||||`, 'a c'],
  ['the pipe a cell escapes', '|a \\| b|`c \\| d`|\n|-|-|', 'a | b `c | d`'],
  ['a table in a quote', '> |a|b|\n> |-|-|\n> |1|2|', '> a b\n>\n> 1 2'],

  ['a rule to nothing', 'a\n\n---\n\nb', 'a\n\nb'],
  ['a rule between two lists, which stay two', '- a\n\n---\n\n- b', '- a\n\n* b'],
  ['a rule between two quotes, which stay two', '> a\n\n---\n\n> b', '> a\n\n> b'],

  ['a task box to nothing', '- [x] done', '- done'],
  ['a task box and the spaces after it', '- [ ]   a\n- b', '- a\n- b'],
  ['a task box in a loose list, which stays loose', '- [x] a\n\n  b', '- a\n\n  b'],
  ['a task box before text that looks like one', '- [x] [ ] a', '- \\[ \\] a'],

  ['a footnote to its content', 'x[^1]\n\n[^1]: note', 'x\n\nnote'],
  ['a footnote nothing refers to', '[^1]: a', 'a'],
  ['a footnote of several blocks, where it stands', 'x[^1]\n\n[^1]: a\n\n    > b\n\nc', 'x\n\na\n\n> b\n\nc'],

  ['inline HTML to the text between its tags', '<b onclick="x()">t</b>', 't'],
  ['a block of HTML to its text', '<div><h1>T</h1><img src="https://t.example/x.png" alt="p"></div>', 'T\n\np'],
  ['a block of HTML holding a list', '<ul><li>a</li><li># <b>b</b></li></ul>', '- a\n- \\# **b**'],
  ['a block of HTML holding a task list', '<ul><li><input type="checkbox" checked> a</li></ul>', '- a'],
  ['a list item of HTML outside a list', '<li>a</li>', 'a'],
  ['a list item of HTML with text beside its blocks', '<ul>a<li>b</ul>', '- a\\\n  b'],
  ['a list of HTML inside a link', '<div><a href="https://x.com"><ul><li>a</ul></a></div>', '- [a](https://x.com)'],
  ['a table cell of HTML outside a table', '<td>a</td>', 'a'],
  ['a table row of HTML outside a table', '<tr><td>a<td>b</tr>', 'a b'],
  [
    'a table of HTML inside a link',
    '<div><a href="https://x.com"><table><tr><td>a<td>b</table></a></div>',
    '[a\nb](https://x.com)',
  ],
  ['blocks in a table cell of HTML', '<td>a<p>b</p></td><td><p>c</p>d</td>', 'a\nb\n\nc\nd'],
  [
    'lists and code in a table cell of HTML',
    '<table><tr><td><ul><li>a</ul></td><td>b<pre>c</pre></td><td><pre></pre></td></tr></table>',
    'a b`c`',
  ],

  ['a link to an unsafe address to its text', '[a](javascript:alert(1))', 'a'],
  ['a link definition nothing refers to, to the text it was typed as', 'a\n\n[i]: x', 'a\n\n\\[i\\]: x'],
  [
    'link definitions nothing refers to, each to a paragraph',
    '[1]: Catan\n[2]: Azul',
    '\\[1\\]: Catan\n\n\\[2\\]: Azul',
  ],
  ['a link definition nothing refers to, with its title', '[a\\*b]: <b c> "t"', '\\[a\\*b\\]: b c "t"'],
  [
    'a link definition to an unsafe address nothing refers to',
    '[x]: javascript:alert(1)',
    '\\[x\\]: javascript:alert(1)',
  ],
  ['a link definition in a footnote', '[^1]: [i]: x', '\\[i\\]: x'],
  [
    'a link definition nothing refers to, beside one a link does',
    '[a][j]\n\n[i]: x\n[j]: https://y.com',
    '[a][1]\n\n\\[i\\]: x\n\n[1]: https://y.com',
  ],
  [
    'a link definition only an image referred to',
    '[a][j] ![p][i]\n\n[i]: https://x.com\n[j]: https://y.com',
    '[a][1] p\n\n[1]: https://y.com',
  ],
  ['a link definition only an emptied link referred to', `a [${NO_ALT}][i]\n\n[i]: https://x.com`, 'a'],
  [
    'a link definition after another of its name',
    '[a][i]\n\n[i]: https://x.com\n[i]: https://y.com',
    '[a][1]\n\n[1]: https://x.com',
  ],
  ['a quote of a link definition nothing refers to', 'a\n\n> [i]: x', 'a\n\n> \\[i\\]: x'],
  ['an empty list item, list and quote', 'a\n\n- b\n-\n\n>\n\n1.', 'a\n\n- b'],
  ['a link with no text', 'a [](https://x.com)', 'a'],
  [
    'a link reference with no text, beside one to the same definition',
    '[a][i] [][i]\n\n[i]: https://x.com',
    '[a][1]\n\n[1]: https://x.com',
  ],
  [
    'a link in the text of a link to its text',
    '[a *<https://y.com>*](https://x.com)',
    '[a *https://y.com*](https://x.com)',
  ],
  [
    'a link in the text of a link of HTML to its text',
    '<div><a href="https://x.com"><table><tr><td><iframe src="https://y.com" title="b"></iframe></table></a></div>',
    '[b](https://x.com)',
  ],
  [
    'a link in the text of a link reference to its text',
    '[a <m@y.com>][i]\n\n[i]: https://x.com',
    '[a m@y.com][1]\n\n[1]: https://x.com',
  ],
];

const NESTED: [description: string, markdown: string, cleaned: string][] = [
  ['lists', '- - - - - - x', '- - - - x'],
  ['quotes', '>>>>>> x', '> > > > x'],
  ['lists and quotes counted together', '- > - > - > x', '- > - > x'],
  ['a list of two items, whose text stays apart', '> > > > - a\n> > > > - b', '> > > > a\n> > > >\n> > > > b'],
  ['a list of two items in a tight one', '- - - - a\n        - b\n        - c', '- - - - a\\\n        b\\\n        c'],
  ['code', '- - - - - ```\n          x\n          ```', '- - - - ```\n        x\n        ```'],
  ['a list in a quote in a list, all too deep', '- - - - > - x\n        > - y', '- - - - x\\\n        y'],
  ['a list in a footnote', 'a[^1]\n\n[^1]: - - - - - x', 'a\n\n- - - - x'],
  ['a list of HTML', '> > > > <ul><li>a</li><li>b</li></ul>', '> > > > a\n> > > >\n> > > > b'],
];

/** Lists whose items hold no blank line, where what stands in for a block is a line rather than a paragraph. */
const TIGHT: [description: string, markdown: string, cleaned: string][] = [
  ['a heading and the paragraph after it', '- # a\n  b\n- c', '- a\\\n  b\n- c'],
  ['a heading and code after it', '- # a\n  ```\n  b\n  ```', '- a\n  ```\n  b\n  ```'],
  ['two headings', '- # a\n  # b', '- a\\\n  b'],
  ['paragraphs either side of a rule', '- a\n  ***\n  b', '- a\\\n  b'],
  ['the rows of a table', '- |a|b|\n  |-|-|\n  |1|2|', '- a b\\\n  1 2'],
  ['a footnote', '- a[^1]\n  [^1]: b', '- a\\\n  b'],
  ['paragraphs of HTML', '- <p>a</p><p>b</p>', '- a\\\n  b'],
  ['a line that looks like a heading', '- # a\n  \\# b', '- a\\\n  \\# b'],
  [
    'paragraphs either side of a definition',
    '- # a\n  [i]: https://x.com\n  b [i][]',
    '- a\\\n  b [i][1]\n\n[1]: https://x.com',
  ],
  ['a link definition nothing refers to', '- # a\n  [i]: x\n  b', '- a\\\n  \\[i\\]: x\\\n  b'],
  ['a heading before a list', '- # a\n  - b', '- a\n  - b'],
  ['a numbered list after another list', '- - a\n  * 2. # b', '- - a\n  * 2. b'],
  ['a numbered list in a quote after another list', '- - a\n  > 2. # b', '- - a\n  > 2. b'],
];

/** Text that would be read as something else once what stood beside it has gone. */
const ESCAPED: [description: string, markdown: string, cleaned: string][] = [
  ['a heading, on the same line', `a ${NO_ALT}# b`, 'a # b'],
  ['a heading, starting a line', `a\n${NO_ALT}# b`, 'a\n\\# b'],
  ['a heading, starting a paragraph', `${NO_ALT}# b`, '\\# b'],
  ['an ordered list', `${NO_ALT}1. b`, '1\\. b'],
  ['a list', `${NO_ALT}- b`, '\\- b'],
  ['a quote', `${NO_ALT}> b`, '\\> b'],
  ['a link', `[a]${NO_ALT}(ftp://x.com)`, '\\[a\\](ftp\\://x.com)'],
  [
    'a link reference and a link',
    `[i]${NO_ALT}[b](https://y.com)\n\n[i]: https://x.com`,
    '[i][1][b](https://y.com)\n\n[1]: https://x.com',
  ],
  ['a link reference, before a colon', `[i]${NO_ALT}: b\n\n[i]: https://x.com`, '[i][1]: b\n\n[1]: https://x.com'],
  ['a link reference, before a word', `[i]: b ${NO_ALT}\n\n[i]: https://x.com`, '[i][1]: b\n\n[1]: https://x.com'],
  [
    'a link reference, before text in brackets',
    `[a][i]${NO_ALT}\\[1] [1](u)\n\n[i]: https://x.com`,
    '[a][1]\\[1\\] 1\n\n[1]: https://x.com',
  ],
  [
    'a link reference, after an image',
    `![1](https://t.example/x.png)[a][i]\n\n[i]: https://x.com`,
    '1[a][1]\n\n[1]: https://x.com',
  ],
  ['a link reference, after a mark', `!${NO_ALT}[a][i]\n\n[i]: https://x.com`, '\\![a][1]\n\n[1]: https://x.com'],
  [
    'a link reference whose text is its number',
    `${IMAGE} [1][]\n\n[1]: https://x.com`,
    'p [1][1]\n\n[1]: https://x.com',
  ],
  [
    'a link reference whose text is a number',
    `${IMAGE} [2][] [1][]\n\n[1]: https://x.com\n[2]: https://y.com`,
    'p [2][1] [1][2]\n\n[1]: https://y.com\n\n[2]: https://x.com',
  ],
  [
    'a link reference whose text ends in a bracket',
    `${IMAGE} [a\\]][i]\n\n[i]: https://x.com`,
    'p [a\\]][1]\n\n[1]: https://x.com',
  ],
  [
    'a link reference whose text is code',
    `${NO_ALT}[\`a]: b\`][i]\n\n[i]: https://x.com`,
    '&#x20;[`a]: b`][1]\n\n[1]: https://x.com',
  ],
  ['a link whose text is code', `${NO_ALT}[\`a]: b 'c\`](https://x.com) d'`, "&#x20;[`a]: b 'c`](https://x.com) d'"],
  [
    'a link reference whose text has code in emphasis',
    `${NO_ALT}[a *\`b]: c\`*][i]\n\n[i]: https://x.com`,
    '&#x20;[a *`b]: c`*][1]\n\n[1]: https://x.com',
  ],
  [
    'a link reference whose text is code, on a second line',
    `- # a\n  # ${NO_ALT}[\`a]: b\`][i]\n\n[i]: https://x.com`,
    '- a\\\n  [`a]: b`][1]\n\n[1]: https://x.com',
  ],
  [
    'a link whose text is a mark and code',
    `a\n${NO_ALT}[^\`b]: c\`](https://x.com)`,
    'a\n[ ^`b]: c`](https://x.com "")',
  ],
  [
    'a link reference whose text is a mark and code',
    `a\n${NO_ALT}[^b\`]: c\`][i]\n\n[i]: https://x.com`,
    'a\n[ ^b`]: c`][1]\n\n[1]: https://x.com',
  ],
  ['a link whose text starts with a mark', `${NO_ALT}[^a](https://x.com)`, '[^a](https://x.com)'],
  [
    'link references of one name',
    `${IMAGE} [a][i] [b][j] [I]\n\n[j]: https://y.com\n[i]: https://x.com`,
    'p [a][1] [b][2] [I][1]\n\n[1]: https://x.com\n\n[2]: https://y.com',
  ],
  [
    'a link reference, its label on two lines',
    `${IMAGE}\n[a][b\nc]\n\n[b c]: https://x.com`,
    'p\n[a][1]\n\n[1]: https://x.com',
  ],
  [
    'a link reference, its label a character reference',
    `${IMAGE} [a][b&#10;c]\n\n[b&#10;c]: https://x.com`,
    'p [a][1]\n\n[1]: https://x.com',
  ],
  [
    'a link reference, its label with an escape',
    `${IMAGE} [a\\_b]\n\n[a\\_b]: https://x.com "c"`,
    'p [a_b][1]\n\n[1]: https://x.com "c"',
  ],
  ['a link reference, its label of escapes', labelled('\\*'.repeat(450)), 'p [a][1]\n\n[1]: https://x.com "**b** c"'],
  ['a link reference, its label of letters', labelled('ΐ'.repeat(400)), 'p [a][1]\n\n[1]: https://x.com "**b** c"'],
  [
    'a link reference, its label of other letters',
    labelled('ß'.repeat(520)),
    'p [a][1]\n\n[1]: https://x.com "**b** c"',
  ],
  [
    'the title of a link definition',
    `${IMAGE} [a][i]\n\n[i]: https://x.com "b&#10;&#10;c"`,
    'p [a][1]\n\n[1]: https://x.com "b c"',
  ],
  ['the title of a link', `${IMAGE} [a](https://x.com "b&#10;&#10;c")`, 'p [a](https://x.com "b&#xA;&#xA;c")'],
  ['an email address', `${IMAGE} m@x.com`, 'p <m@x.com>'],
  ['an email address and more', `${IMAGE} [m@x.com\`c\`](mailto:m@x.com)`, 'p [m@x.com`c`](mailto:m@x.com)'],
  ['an email address linked as itself', `${IMAGE} [m@x.com](mailto:m@x.com)`, 'p <m@x.com>'],
  ['an email address no angle brackets hold', `${IMAGE} m@x.com_c`, 'p [m@x.com_c](mailto:m@x.com_c)'],
  ['an email address with nothing before its at sign', `${IMAGE} [@ab](mailto:@ab)`, 'p [@ab](mailto:@ab)'],
  [
    'an email address of other characters',
    `${IMAGE} [a&b@x.com](mailto:a&b@x.com)`,
    'p [a\\&b@x.com](mailto:a\\&b@x.com)',
  ],
  [
    'an email address no angle brackets hold, and more',
    `${IMAGE} [m@x.com_c\`d\`](mailto:m@x.com_c)`,
    'p [m@x.com_c`d`](mailto:m@x.com_c)',
  ],
  ['strikethrough that meets strikethrough', `~~a~~${NO_ALT}~~b~~${NO_ALT}~~c~~`, '~~abc~~'],
  ['strikethrough that meets markers', `~~a~~${NO_ALT}~~~b~~~`, '~~a~~\\~\\~\\~b\\~\\~\\~'],
  ['strikethrough in strikethrough', `~~a ~~b~~${NO_ALT}~~`, '~~a b~~'],
  ['bold in bold', `****a** b** ${IMAGE}`, '**a b** p'],
  ['bold in a link in bold', `**[**a**](https://x.com) b** ${IMAGE}`, '**[a](https://x.com) b** p'],
  [
    'bold in a link reference in bold',
    `**[**a**][i] b** ${IMAGE}\n\n[i]: https://x.com`,
    '**[a][1] b** p\n\n[1]: https://x.com',
  ],
  ['strikethrough that meets strikethrough, in bold', `**~~a~~${NO_ALT}~~b~~**`, '**~~ab~~**'],
  ['bold in bold in bold', `**a **b **c** d** e** ${IMAGE}`, '**a b c d e** p'],
  ['bold that meets bold', `**a**${NO_ALT}**b**`, '**ab**'],
  ['bold that meets italics', `**a**${NO_ALT}*b*`, '**a**_b_'],
  ['bold before a letter', `**a!**${NO_ALT}b`, '**a!**&#x62;'],
  ['a code span that meets a code span', `\`a\`${NO_ALT}\`b\``, '`ab`'],
  [
    'a code span that meets a code span, in a link reference',
    `[\`a\`${NO_ALT}\`b\`][i]\n\n[i]: https://x.com`,
    '[`ab`][1]\n\n[1]: https://x.com',
  ],
  ['a code span of two lines', `${NO_ALT}\`\`\`a\nb\`c\`\`d\`\`\``, '```a b`c``d```'],
  ['lines of markers', `a ${NO_ALT}\n\\-\n\\- b`, 'a\n\\-\n\\- b'],
  ['lines of markers ended by a character reference', `a ${NO_ALT}&#13;\\-&#13;\\- b`, 'a\n\\-\n\\- b'],
  [
    'a numbered list straight after a line',
    '- # a\n  - 2. ```\n       b\n       ```',
    '- a\n\n  - 2. ```\n       b\n       ```',
  ],
  ['a numbered list straight after a line, in a quote', '- # a\n  > 2. b', '- a\n\n  > 2. b'],
  ['a list numbered to the highest number', '# a\n\n999999999. b\n1. c', 'a\n\n999999998. b\n999999999. c'],
  ['a paragraph after a nested list', '- a\n  - b\n  # c', '- a\n\n  - b\n\n  c'],
  ['a paragraph after a nested quote', '- a\n  > b\n  # c', '- a\n\n  > b\n\n  c'],
  ['a quote after a quote', '- a\n  > b\n  ***\n  > c', '- a\n\n  > b\n\n  > c'],
  ['what follows the language of code', `${IMAGE}\n\n\`\`\`js &#32;a&#32;\nb\n\`\`\``, 'p\n\n```js a\nb\n```'],
  ['a hard break', `a ${NO_ALT}  \nb`, 'a\\\nb'],
  ['a newline after a hard break', `a\\\n${NO_ALT}\nb`, 'a\\\nb'],
  ['a hard break ending a paragraph', `a\\\n${NO_ALT}`, 'a'],
  ['a hard break ending a heading', `a\\\n${NO_ALT}\n===`, 'a'],
  ['a hard break starting a heading', `${NO_ALT}\\\na\n===`, 'a'],
  ['a hard break ending emphasis', `**a\\\n${NO_ALT}**\n\nb`, '**a**\n\nb'],
];

/** A message with a link reference of that label, whose definition has a title. */
function labelled(label: string): string {
  return `${IMAGE} [a][${label}]\n\n[${label}]: https://x.com "**b** c"`;
}

/** Messages that show nothing. */
const EMPTY = [
  `[${NO_ALT}][i]\n\n[i]: https://x.com`,
  '- ',
  '1.\n2.',
  '>',
  '> - >',
  '#',
  '---',
  '[](https://x.com)',
  `**${NO_ALT}**`,
  `- [x] ${NO_ALT}`,
  `![ ](https://t.example/x.png)\\\n${NO_ALT}`,
  `|${NO_ALT}|\n|-|`,
  '<!-- a -->',
  '&nbsp;',
  '&#x200B;',
  '[&nbsp;](https://x.com)',
  '```\n```',
  '` `',
];

const ALL: [description: string, markdown: string][] = [
  ...[...UNCHANGED, ...EMPTY].map((markdown): [string, string] => [JSON.stringify(markdown), markdown]),
  ...[...REDUCED, ...NESTED, ...TIGHT, ...ESCAPED].map(([description, markdown]): [string, string] => [
    description,
    markdown,
  ]),
];

describe('cleanChatTree (#1545)', () => {
  it.each(UNCHANGED)('says there was nothing to change in %j', (markdown) => {
    expect(cleanChatTree(parseMarkdown(markdown))).toBe(false);
  });

  it.each(REDUCED)('reduces %s', (_, markdown, cleaned) => {
    expect(clean(markdown)).toBe(cleaned);
  });

  it.each(NESTED)('keeps what is nested over 4 deep: %s', (_, markdown, cleaned) => {
    expect(clean(markdown)).toBe(cleaned);
  });

  it.each(TIGHT)('keeps a tight list tight: %s', (_, markdown, cleaned) => {
    expect(clean(markdown)).toBe(cleaned);
    expect(nodesUnder(parseMarkdown(cleaned)).filter(({ node }) => 'spread' in node && node.spread)).toEqual([]);
  });

  it.each(ESCAPED)('writes what is left so that it reads back as it was: %s', (_, markdown, cleaned) => {
    expect(clean(markdown)).toBe(cleaned);
  });

  it.each(EMPTY)('leaves nothing of %j, which shows nothing', (markdown) => {
    const tree = parseMarkdown(markdown);

    expect(cleanChatTree(tree)).toBe(true);
    expect(tree.children).toEqual([]);
  });

  it("keeps a table row's text as one", () => {
    const tree = parseMarkdown('|a|b|\n|-|-|');
    cleanChatTree(tree);

    expect(tree.children).toEqual([{ type: 'paragraph', children: [expect.objectContaining({ value: 'a b' })] }]);
  });

  it('has nothing to change in an empty message', () => {
    expect(cleanChatTree(parseMarkdown(''))).toBe(false);
  });

  it('leaves a tree too deep to recurse into to the caller', () => {
    let deepest: BlockContent = { type: 'paragraph', children: [{ type: 'text', value: 'x' }] };
    for (let depth = 0; depth < 100_000; depth++) {
      deepest = { type: 'blockquote', children: [deepest] };
    }

    expect(() => cleanChatTree({ type: 'root', children: [deepest] })).toThrow(RangeError);
  });

  describe.each(ALL)('what is left of a message, as written: %s', (_, markdown) => {
    const tree = parseMarkdown(markdown);
    cleanChatTree(tree);

    const shown = shownText(tree);
    const written = serializeMarkdown(tree);

    const sent = parseMarkdown(markdown);
    sanitizeTree(sent);

    it('holds only what a chat message may, nested at most 4 deep', () => {
      const nodes = nodesUnder(parseMarkdown(written));

      expect(nodes.map(({ node }) => node.type).filter((type) => !ALLOWED.has(type))).toEqual([]);
      expect(nodes.filter(({ node }) => 'checked' in node && typeof node.checked === 'boolean')).toEqual([]);
      expect(nodes.filter(({ depth }) => depth > 4)).toEqual([]);
      expect(holdsOnlyChat(parseMarkdown(written))).toBe(true);
    });

    it('reads back as the same text', () => {
      expect(shownText(parseMarkdown(written))).toBe(shown);
    });

    it('reads back with each link leading where it did', () => {
      expect(links(parseMarkdown(written))).toEqual(links(sent));
    });

    it('has nothing left to change, and is written the same again', () => {
      const again = parseMarkdown(written);

      expect(cleanChatTree(again)).toBe(false);
      expect(serializeMarkdown(again)).toBe(written);
    });
  });
});

describe('holdsOnlyChat (#1545)', () => {
  it.each([
    ['a heading', '# a'],
    ['an image', '![a](https://t.example/x.png)'],
    ['raw HTML', '<b>a</b>'],
    ['a table', '|a|\n|-|'],
    ['a rule', '---'],
    ['a footnote', '[^1]: b'],
    ['a task box', '- [x] a'],
    ['lists nested 5 deep', '- - - - - a'],
    ['quotes and lists nested 5 deep', '> - > - > a'],
  ])('says a message with %s holds more than a chat message may', (_, markdown) => {
    expect(holdsOnlyChat(parseMarkdown(markdown))).toBe(false);
  });

  it('says a message nested 4 deep holds only what a chat message may', () => {
    expect(holdsOnlyChat(parseMarkdown('> - > - **a** [b](https://x.com)'))).toBe(true);
  });
});
