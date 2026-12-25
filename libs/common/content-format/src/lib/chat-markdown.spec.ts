import type { Nodes } from 'mdast';
import { holdsOnlyChat } from './chat';
import { prepareChatMarkdown, storedMentionIds } from './chat-markdown';
import { parseMarkdown, serializeMarkdown } from './markdown';

// The parser and the serializer as they are, each behind a mock that a test
// can answer for once: with Markdown of its own, or as the tree code does for
// a tree too deep to recurse into.
jest.mock('./markdown', () => {
  const actual = jest.requireActual<typeof import('./markdown')>('./markdown');
  return {
    ...actual,
    parseMarkdown: jest.fn(actual.parseMarkdown),
    serializeMarkdown: jest.fn(actual.serializeMarkdown),
  };
});

const NOBODY: ReadonlySet<string> = new Set();
const ANA: ReadonlySet<string> = new Set(['ana']);
const EVERYBODY: ReadonlySet<string> = new Set(['ana', 'bob', 'cy', 'x', 'y']);

function render(markdown: string, readers = ANA): string {
  return prepareChatMarkdown(markdown).render(readers).body;
}

function nodesUnder(parent: Nodes): Nodes[] {
  const children: readonly Nodes[] = 'children' in parent ? parent.children : [];
  return children.flatMap((node) => [node, ...nodesUnder(node)]);
}

/** The text a reader is shown. */
function shownText(markdown: string): string {
  return nodesUnder(parseMarkdown(markdown))
    .map((node) => ('value' in node ? node.value : ''))
    .join('');
}

/** The ids of the mentions that stored text spells, outside code, as a read by pattern would find them there. */
function storedOutsideCode(stored: string): string[] {
  const code = nodesUnder(parseMarkdown(stored))
    .filter((node) => node.type === 'code' || node.type === 'inlineCode')
    .map(({ position }) => [position?.start.offset ?? 0, position?.end.offset ?? 0]);

  return [...stored.matchAll(/<@([A-Za-z0-9]{1,64})>/g)]
    .filter(({ index }) => !code.some(([start, end]) => index >= start && index < end))
    .map(([, id]) => id);
}

/** Every token, as one is sent, in the text of stored Markdown as it's read: text nodes side by side are one text. */
function tokensInText(stored: string): string[] {
  const textsUnder = (parent: Nodes): string[] => {
    const texts = [''];
    for (const node of 'children' in parent ? parent.children : []) {
      if (node.type === 'text') {
        texts[texts.length - 1] += node.value;
      } else {
        texts.push(...textsUnder(node), '');
      }
    }

    return texts;
  };

  return textsUnder(parseMarkdown(stored)).flatMap((text) =>
    Array.from(text.matchAll(/<@[A-Za-z0-9]{1,64}(?:\|[^<>|\r\n]{1,100})?>/g), ([token]) => token),
  );
}

const LONG_ID = 'a'.repeat(65);
const LONG_LABEL = 'x'.repeat(101);

/** As deep as plain text is read instead of Markdown. */
const TOO_DEEP = '- '.repeat(33);

/** Messages that name users, with `ana` the only one who can read the chat. */
const NAMED: [markdown: string, mentionIds: string[], rendered: string][] = [
  ['[i]: https://x.com "<@ana|A>"', ['ana'], String.raw`\[i\]: https\://x.com "<@ana>"`],
  ['hi <@ana|Ana B>', ['ana'], 'hi <@ana>'],
  ['hi <@bob|Bob>', ['bob'], 'hi @Bob'],
  ['hi <@bob>', ['bob'], 'hi @bob'],
  ['<@ana> <@ana|A>', ['ana'], '<@ana> <@ana>'],
  ['<@bob> <@ana> <@cy|Cy> <@bob|B>', ['bob', 'ana', 'cy'], '@bob <@ana> @Cy @B'],
  ['<@b<b></b>ob>', ['bob'], '@bob'],
  [String.raw`\<@bob>`, ['bob'], '@bob'],
  ['&lt;@bob&gt;', ['bob'], '@bob'],
  ['[<@ana|A>](https://x.com) and **<@bob|B>**', ['ana', 'bob'], '[<@ana>](https://x.com) and **@B**'],
  ['> - <@ana|A>\n>   <@bob>', ['ana', 'bob'], '> - <@ana>\n>   @bob'],
  ['# <@ana|A>', ['ana'], '<@ana>'],
  ['|<@ana\\|A>|<@bob>|\n|-|-|', ['ana', 'bob'], '<@ana> @bob'],
  ['<p><@ana|A></p>', ['ana'], '<@ana>'],
  ['<@ana|A>\n<@bob|B>\\\n<@ana>', ['ana', 'bob'], '<@ana>\n@B\\\n<@ana>'],
  ['<@bob|B>\n\\-\n\\- a', ['bob'], '@B\n\\-\n\\- a'],
  ['[a](https://x.com/<@ana>) <@ana>', ['ana'], '[a](https://x.com/%3C@ana>) <@ana>'],
  ['awww...<@ana|A>', ['ana'], String.raw`awww\...<@ana>`],
  ['1w<b></b>ww.x.com<@ana|A>', ['ana'], String.raw`1www\.x.com<@ana>`],
  ['<div>ahttps://<@bob|x><@ana></div>', ['bob', 'ana'], String.raw`ahttps\://@x<@ana>`],
  ['hi <@bob|Bob >', ['bob'], 'hi @Bob'],
  ['**<@bob|\tB >** <@ana| A >', ['bob', 'ana'], '**@B** <@ana>'],
  ['<@bob| > <@bob|&nbsp; >', ['bob'], '@bob @bob'],
  [`<@${'a'.repeat(64)}|${'x'.repeat(100)}>`, ['a'.repeat(64)], `@${'x'.repeat(100)}`],
];

/** Where a token is no mention, though it is in the message. */
const NEVER: [where: string, markdown: string, rendered: string][] = [
  ['a code span', '`<@ana>` and `<@bob|B>`', '`<@ana>` and `<@bob|B>`'],
  ['a code block', '```\n<@ana> <@bob|B>\n```', '```\n<@ana> <@bob|B>\n```'],
  ['an indented code block', '    <@ana>', '    <@ana>'],
  ['what follows the language of a code block', '```js <@ana> <@bob|B>\nx\n```', '```js <@ana> <@bob|B>\nx\n```'],
  ['the title of a link', '[a](https://x.com "<@ana|A> <@bob>")', '[a](https://x.com "@A @bob")'],
  ['the alt text of an image', 'a ![<@ana|A> and <@bob>](https://t.example/x.png "<@ana>")', 'a @A and @bob'],
  ['the alt text of an image no message may show', '![<@ana>](javascript:alert(1))', '@ana'],
  ['the alt text of an image reference', '![<@ana>][i]\n\n[i]: https://t.example/x.png', '@ana'],
  [
    'a title that holds an address',
    '[a](https://x.com "at https://y.com/<@ana|A>")',
    '[a](https://x.com "at https://y.com/@A")',
  ],
  ['the title of a link definition', '[a][i]\n\n[i]: https://x.com "<@ana>"', '[a][1]\n\n[1]: https://x.com "@ana"'],
  ['the address of a link', '[a](https://x.com/<@ana>?<@bob|B>)', '[a](https://x.com/%3C@ana>?<@bob|B>)'],
  [
    'the end of an address that is written between angle brackets',
    String.raw`[a](<https://x.com/a b\<@ana>)`,
    String.raw`[a](<https://x.com/a b%3C@ana>)`,
  ],
  [
    'the end of an address with a control character in it',
    '[a](<https://x.com/\u0001\\<@ana>)',
    '[a](<https://x.com/\u0001%3C@ana>)',
  ],
  [
    'the end of an address with a delete character in it',
    '[a](<https://x.com/\u007F\\<@ana>)',
    '[a](<https://x.com/\u007F%3C@ana>)',
  ],
  ['the address of a link definition', '[a][i]\n\n[i]: https://x.com/<@ana>', '[a][1]\n\n[1]: https://x.com/%3C@ana>'],
  ['the label of a link reference', '[a][<@ana>]\n\n[<@ana>]: https://x.com', '[a][1]\n\n[1]: https://x.com'],
];

/** Text that starts as a token does and isn't one, which is stored as written. */
const STARTED = [
  'vector<@Nullable String>',
  'a <@ b',
  '<@bob',
  '<@bob|',
  'Map<@A, @B>',
  '<@bob|*Bob*>',
  '<@ana|*Ana*>',
  '<@bob|a\nb>',
  '<@bob smith>',
  `<@${LONG_ID}>`,
  `<@bob|${LONG_LABEL}>`,
  '<@bob|a|b>',
  '<@bob|>',
  '<@bob|`x`>',
  '<@bob|[x](https://x.com)>',
  '<@bob|www.x.com>',
  '<<@bob',
  '<@y|aa <@b cc>',
  '[a](https://x.com "<@bob|x")>',
  '[a](https://x.com "<@bob|a&#10;&#10;b>")',
  '[a](https://x.com "<@bob|a&#13;b>")',
];

/**
 * Text that Markdown reads as a bare address, on to the next space: not as a
 * link yet, since HTML held it, and with a token straight after it.
 */
const ADDRESSED: [markdown: string, rendered: string][] = [
  ['<div>https://x.com/a<@ana></div>', String.raw`https\://x.com/a\@ana`],
  ['<div>see HTTP://x.com/a?b=<@ana|A>.</div>', String.raw`see HTTP\://x.com/a?b=@A.`],
  ['<div>www.x.com/<<@ana|A></div>', String.raw`www\.x.com/<@A`],
  ['<div><@bob|https://x.com/><@ana></div>', String.raw`@https\://x.com/@ana`],
  ['<div><@bob|https:/>/x.com<@ana></div>', String.raw`@https\://x.com\@ana`],
  ['<div><@bob|w>ww.x.com<@ana></div>', String.raw`@www\.x.com\@ana`],
  ['w<b></b>ww.x.com<@ana|A>', String.raw`www\.x.com\@A`],
  [`${TOO_DEEP}https://x.com/<@ana>`, String.raw`\- ${'- '.repeat(32)}https\://x.com/@ana`],
];

/** Tokens that a token taken out leaves. */
const LEFT: [markdown: string, mentionIds: string[], rendered: string][] = [
  ['<<@x|bob>>', ['x'], '@bob'],
  ['<<@x|ana>>', ['x'], '@ana'],
  ['<<@x|ana>> <@ana>', ['x', 'ana'], '<@ana> <@ana>'],
  ['<<<@x|a>|b>|c>', ['x'], '@c'],
  ['<<@x|bo>b>', ['x'], '@bob'],
  ['<<@x| bob >>', ['x'], '@bob'],
  ['<@x|<@bob>>', ['bob'], '@@bob'],
  ['<@y|<@x|a> <@ana|b>>', ['x', 'ana'], '<@y|@a <@ana>>'],
  ['<@x|<@ana>>', ['ana'], '<@x|<@ana>>'],
];

/** Labels, each as the text it is once the token has gone. */
const LABELS: [label: string, markdown: string, text: string][] = [
  ['with markers', String.raw`<@bob|\*Bob\* \_x\_ \~\~y\~\~>`, '@*Bob* _x_ ~~y~~'],
  ['that is a link', String.raw`<@bob|\[x\]\(javascript:alert\(1\)\)>`, '@[x](javascript:alert(1))'],
  ['that is an image', String.raw`<@bob|!\[x\]\(x.png\)>`, '@![x](x.png)'],
  ['that is code', '<@bob|&#96;x&#96;>', '@`x`'],
  ['that is a heading', '<@bob|# x>', '@# x'],
  ['that is a list item', '- <@bob|- x>', '@- x'],
  ['that is a character reference', '<@bob|&amp;amp;>', '@&amp;'],
  ['that ends a character reference', '<@bob|&>amp;', '@&amp;'],
  ['that turns the text around', '<@bob|\u202Eevil\u202C>', '@\u202Eevil\u202C'],
];

/** Messages that are stored exactly as sent. */
const AS_SENT = [
  'hi',
  '__b__ and <@ana>',
  String.raw`\<@ana>`,
  'a\n<@ana>\n',
  '\u00A0<@ana> ',
  '- <@ana>\n- `<@bob>`',
  '__b__ `x`<@ana>',
  '__b__ <@ana>`x`',
  'awww...<@ana>',
  String.raw`[a](https://x.com/b\<@ana)`,
  'a <@ b, <@> and <@-x>',
  '3 < 4 and <b',
];

/** More formatting side by side than is written out again, which a message is as plain text. */
const FORMATTED = '~~a~~**b**~~c~~**d** '.repeat(126);

/** Mentions of a reader that the message spells in another way than they're stored. */
const SPELLED: [markdown: string, rendered: string][] = [
  ['&lt;@ana&gt;', '<@ana>'],
  ['<@an&#97;>', '<@ana>'],
  ['<&#64;ana>', '<@ana>'],
  [String.raw`__b__ <@ana\>`, '**b** <@ana>'],
  ['&lt;@ana> `<@ana>`', '<@ana> `<@ana>`'],
  ['&lt;@ana&gt; <@ana>', '<@ana> <@ana>'],
];

/** Text nested as tokens are, which holds none, at 4,000 characters. */
const NESTED = `${'<'.repeat(2_000)}@x y${'>'.repeat(2_000)}`;

/** Messages with nothing to show. */
const EMPTY = ['', '  \n', '![](https://t.example/x.png)', '&#x200B;', '[](https://x.com)', '<!-- <@ana> -->'];

/** Messages of markers with nothing in them, each read as the text it was typed as. */
const MARKERS: [markdown: string, rendered: string][] = [
  ['4.', String.raw`4\.`],
  ['10)', String.raw`10\)`],
  ['-', String.raw`\-`],
  ['>', String.raw`\>`],
  ['#', String.raw`\#`],
  ['---', String.raw`\---`],
  ['***', String.raw`\*\*\*`],
  ['~~~', String.raw`\~\~\~`],
  ['1.\n2.\n3.', '1.\\\n2.\\\n3\\.'],
  ['> - >', String.raw`\> - >`],
];

/** Messages without a token that aren't stored as sent. */
const REDUCED: [markdown: string, rendered: string][] = [
  ['# Title', 'Title'],
  ['a ![p](https://t.example/x.png) b', 'a p b'],
  ['<b onclick="x()">t</b>', 't'],
  ['[a](javascript:alert(1))', 'a'],
  ['- [x] done', '- done'],
  ['Vote:\n\n[1]: Catan\n[2]: Azul', 'Vote:\n\n\\[1\\]: Catan\n\n\\[2\\]: Azul'],
  ['[Ana]: yes', String.raw`\[Ana\]: yes`],
];

const ALL = [
  ...NAMED.map(([markdown]) => markdown),
  ...NEVER.map(([, markdown]) => markdown),
  ...STARTED,
  ...LEFT.map(([markdown]) => markdown),
  ...LABELS.map(([, markdown]) => markdown),
  ...AS_SENT,
  ...SPELLED.map(([markdown]) => markdown),
  ...EMPTY,
  ...MARKERS.map(([markdown]) => markdown),
  ...REDUCED.map(([markdown]) => markdown),
  'ok\n\n4.',
  '4.\n\n[1]: Catan',
  '[a][<@cy>] &lt;@ana&gt;\n\n[<@cy>]: https://x.com',
  '<div><img src="https://t.example/x.png" alt="<@ana|A> and <@bob|B>"></div>',
  '[<@bob|bob>](mailto:@bob)',
  '[@bob](mailto:@bob)',
  '`<@bob|x`>',
  '`<@bob`>',
  '<@bob|x `y`> `<@bob>`',
  'a<@bob|b.com> and [a<@b.c](mailto:a@b.c)',
  `${TOO_DEEP}<@bob|Bob> and <@ana|A>`,
  `${'*a'.repeat(2_001)} <@ana|A> <@bob>`,
  `${FORMATTED}<@ana>`,
  'x <@bob|B> http://example.com:99999 and xmpp:a@example.com',
  '<@ana> m@x.com and m@x.com_c',
].map((markdown): [string, string] => [
  markdown.length > 80
    ? `${JSON.stringify(markdown.slice(0, 20))} and ${markdown.length - 20} more`
    : JSON.stringify(markdown),
  markdown,
]);

describe('prepareChatMarkdown (#1545)', () => {
  it.each(NAMED)(
    'reads who %j names, and keeps the mention of whoever can read the chat',
    (markdown, ids, rendered) => {
      const prepared = prepareChatMarkdown(markdown);

      expect(prepared.mentionIds).toEqual(ids);
      expect(prepared.render(ANA).body).toBe(rendered);
    },
  );

  it.each(NEVER)('reads no mention in %s', (_, markdown, rendered) => {
    const prepared = prepareChatMarkdown(markdown);

    expect(prepared.mentionIds).toEqual([]);
    expect(prepared.render(ANA).body).toBe(rendered);
    expect(prepared.render(EVERYBODY).body).toBe(rendered);
  });

  it('leaves the address of a link leading where it did', () => {
    const addresses = nodesUnder(parseMarkdown(render('[a](https://x.com/<@ana>?<@bob|B>)'))).flatMap((node) =>
      node.type === 'link' ? [new URL(node.url).href] : [],
    );

    expect(addresses).toEqual([new URL('https://x.com/<@ana>?<@bob|B>').href]);
  });

  it('reads the alt text of an image in a block of HTML as the text it becomes', () => {
    const prepared = prepareChatMarkdown('<div><img src="https://t.example/x.png" alt="<@ana|A> and <@bob|B>"></div>');

    expect(prepared.mentionIds).toEqual(['ana', 'bob']);
    expect(prepared.render(ANA).body).toBe('<@ana> and @B');
  });

  it.each(STARTED)('stores what only starts as a token as it was written: %j', (markdown) => {
    const prepared = prepareChatMarkdown(markdown);

    expect(prepared.mentionIds).toEqual([]);
    expect(prepared.render(ANA).body).toBe(markdown);
    expect(prepared.render(EVERYBODY).body).toBe(markdown);
    expect(storedMentionIds(markdown)).toEqual([]);
  });

  it('writes what only starts as a token as it was, where the message is written out again', () => {
    expect(render('<@bob|*Bob*> and <@bob|B>')).toBe('<@bob|*Bob*> and @B');
    expect(render('__a__ vector<@Nullable String> <@ana|A>')).toBe('**a** vector<@Nullable String> <@ana>');
    expect(render('<@bob <@bob|B>\n<@bob|\n<@ana|A>')).toBe('<@bob @B\n<@bob|\n<@ana>');
  });

  it.each(ADDRESSED)(
    'keeps no mention straight after a bare address, which would be read on into it: %j',
    (markdown, rendered) => {
      const prepared = prepareChatMarkdown(markdown);

      expect(prepared.mentionIds).toContain('ana');
      expect(prepared.render(ANA).body).toBe(rendered);
    },
  );

  it('keeps a mention after a bare address when a space parts them, or the address is a link already', () => {
    expect(render('<div>https://x.com/a <@ana|A></div>')).toBe(String.raw`https\://x.com/a <@ana>`);
    expect(render(`${TOO_DEEP}https://x.com/a\n<@ana|A>`)).toBe(
      `${String.raw`\- ${'- '.repeat(32)}https\://x.com/a`}\\\n<@ana>`,
    );
    expect(render('w<b></b>ww.x.com\t<@ana|A>')).toBe('www\\.x.com\t<@ana>');
    expect(render('w<b></b>ww.x.com\n<@ana|A>')).toBe('www\\.x.com\n<@ana>');
    expect(render('https://x.com/a<@ana|A>')).toBe('<https://x.com/a><@ana>');
    expect(render('<div>https://x.com/a> <@ana|A></div>')).toBe(String.raw`https\://x.com/a> <@ana>`);
    expect(render('<div><@bob|https://x.com/><@ana></div>', EVERYBODY)).toBe('<@bob><@ana>');
    expect(render('<div><@bob|www.><@ana></div>', EVERYBODY)).toBe('<@bob><@ana>');
  });

  it('leaves code that starts as a token, and the text after it, as they are', () => {
    expect(render('`<@bob|x`> and `<@bob`>')).toBe('`<@bob|x`> and `<@bob`>');
  });

  it.each(LEFT)('reads %j again once a token has gone from it', (markdown, ids, rendered) => {
    const prepared = prepareChatMarkdown(markdown);

    expect(prepared.mentionIds).toEqual(ids);
    expect(prepared.render(ANA).body).toBe(rendered);
  });

  it('keeps no mention of someone the message only names once a token has gone', () => {
    expect(render('<<@x|bob>>', EVERYBODY)).toBe('<<@x>>');
    expect(render('<<@x|bob>>', new Set(['bob']))).toBe('@bob');
  });

  it.each(LABELS)('writes a label %s as text', (_, markdown, text) => {
    const rendered = render(markdown);
    const nodes = nodesUnder(parseMarkdown(rendered));

    expect(nodes.map(({ type }) => type).filter((type) => !['list', 'listItem', 'paragraph'].includes(type))).toEqual([
      'text',
    ]);
    expect(shownText(rendered)).toBe(text);
  });

  it('writes a link whose text becomes its own address so that it reads back as a link, not a token', () => {
    expect(render('[<@bob|bob>](mailto:@bob)')).toBe('[@bob](mailto:@bob)');
    expect(render('[@bob](mailto:@bob)')).toBe('[@bob](mailto:@bob)');
  });

  it('keeps a mention after a scheme with no address after it, which no link reads on into', () => {
    expect(render('https://<@ana>')).toBe('https://<@ana>');
    expect(render('<div>see https://<@ana|A> or www.<@ana></div>')).toBe(
      String.raw`see https\://<@ana> or www\.<@ana>`,
    );
  });

  it.each(AS_SENT)('stores %j exactly as sent', (markdown) => {
    expect(render(markdown)).toBe(markdown);
  });

  it('stores a message with more formatting than is written out as sent, when nothing in it has to change', () => {
    expect(render(`${FORMATTED}<@ana>`)).toBe(`${FORMATTED}<@ana>`);
  });

  it.each(SPELLED)('writes the mention in %j as it is stored', (markdown, rendered) => {
    expect(render(markdown)).toBe(rendered);
    expect(storedMentionIds(render(markdown))).toEqual(['ana']);
  });

  it.each(EMPTY)('renders nothing of %j, which shows nothing', (markdown) => {
    const prepared = prepareChatMarkdown(markdown);

    expect(prepared.mentionIds).toEqual([]);
    expect(prepared.render(EVERYBODY).body).toBe('');
  });

  it.each(MARKERS)('reads %j, which shows nothing but markers, as the text it was typed as', (markdown, rendered) => {
    expect(render(markdown)).toBe(rendered);
  });

  it('leaves out a block of markers alone where the rest of the message shows', () => {
    expect(render('ok\n\n4.')).toBe('ok');
    expect(render('4.\n\n[1]: Catan')).toBe(String.raw`\[1\]: Catan`);
  });

  it.each(REDUCED)('stores %j as what a chat message may hold', (markdown, rendered) => {
    expect(render(markdown)).toBe(rendered);
  });

  it('renders for each set of readers, whatever it rendered before', () => {
    const prepared = prepareChatMarkdown('<@ana|A> <@bob|B> [a](https://x.com "<@ana>")');

    expect(prepared.render(ANA).body).toBe('<@ana> @B [a](https://x.com "@ana")');
    expect(prepared.render(new Set(['bob'])).body).toBe('@A <@bob> [a](https://x.com "@ana")');
    expect(prepared.render(NOBODY).body).toBe('@A @B [a](https://x.com "@ana")');
    expect(prepared.render(ANA).body).toBe('<@ana> @B [a](https://x.com "@ana")');
    expect(prepared.mentionIds).toEqual(['ana', 'bob']);
  });

  // What a send stores beside the text, so that a read parses nothing (#1954).
  describe('the mentions a render answers (#1954)', () => {
    it('are of those whose mention it kept', () => {
      expect(prepareChatMarkdown('<@ana> and <@bob|B>').render(ANA)).toEqual({
        body: '<@ana> and @B',
        mentionIds: ['ana'],
      });
    });

    it.each([
      ['stored as sent', '<@bob> <@ana> <@bob>', '<@bob> <@ana> <@bob>'],
      ['written out again', '__a__ <@bob|B> <@ana> <@bob>', '**a** <@bob> <@ana> <@bob>'],
    ])('are listed once each, in the order the text first names them, when it is %s', (_, markdown, body) => {
      expect(prepareChatMarkdown(markdown).render(EVERYBODY)).toEqual({ body, mentionIds: ['bob', 'ana'] });
    });

    it.each(['`<@ana>`', '```\n<@ana>\n```', '    <@ana>'])(
      'are none for %j, which names someone only in code',
      (markdown) => {
        expect(prepareChatMarkdown(markdown).render(ANA)).toEqual({ body: markdown, mentionIds: [] });
      },
    );

    it('are none for a message kept as plain text, whoever it named', () => {
      const prepared = prepareChatMarkdown(`${FORMATTED}<@bob|B> <@ana>`);

      expect(prepared.mentionIds).toEqual(['bob', 'ana']);
      expect(prepared.render(EVERYBODY).mentionIds).toEqual([]);
    });

    it.each(EMPTY)('are none for %j, which renders as nothing', (markdown) => {
      expect(prepareChatMarkdown(markdown).render(EVERYBODY)).toEqual({ body: '', mentionIds: [] });
    });
  });

  describe('a message read as plain text', () => {
    it('reads who a message nested too deep names, as text', () => {
      const prepared = prepareChatMarkdown(`${TOO_DEEP}<@bob|Bob> and <@ana|A> *x*`);

      expect(prepared.mentionIds).toEqual(['bob', 'ana']);
      expect(prepared.render(ANA).body).toBe(String.raw`\- ${'- '.repeat(32)}@Bob and <@ana> \*x\*`);
    });

    it('reads a message that starts with a byte order mark', () => {
      expect(render(`\uFEFF${TOO_DEEP}<@bob|Bob> and <@ana|A>`)).toBe(String.raw`\- ${'- '.repeat(32)}@Bob and <@ana>`);
    });

    it('reads who a message with too many emphasis markers names, as text', () => {
      const prepared = prepareChatMarkdown(`${'*a'.repeat(2_001)} <@ana|A> <@bob>`);

      expect(prepared.mentionIds).toEqual(['ana', 'bob']);
      expect(prepared.render(ANA).body).toBe(`${String.raw`\*a`.repeat(2_001)} <@ana> @bob`);
    });

    it('keeps a message with more formatting than is written out as plain text that names nobody', () => {
      const prepared = prepareChatMarkdown(`${FORMATTED}<@bob|B> <@ana>`);

      expect(prepared.mentionIds).toEqual(['bob', 'ana']);
      expect(prepared.render(ANA).body).toBe(`${String.raw`\~\~a\~\~\*\*b\*\*\~\~c\~\~\*\*d\*\* `.repeat(126)}@B @ana`);
    });

    it('renders nothing of text too long to read back', () => {
      expect(render(`<@bob> ${'x'.repeat(20_000)}`)).toBe('');
    });
  });

  describe('time to resolve tokens', () => {
    /**
     * How many times longer a message four times as long takes: about 4 when
     * time grows in proportion to length, about 16 when it grows with its
     * square. Measured as convert.spec.ts measures converting: each side is
     * the fastest of five rounds, taken in turn with the other side's, and
     * each round averages as many runs as fill 10 ms.
     */
    function growth(run: (length: number) => unknown, length: number): number {
      const timeEach = (n: number) => {
        const started = performance.now();
        let runs = 0;
        let elapsed: number;
        do {
          run(n);
          runs++;
          elapsed = performance.now() - started;
        } while (elapsed < 10);

        return elapsed / runs;
      };

      let short = Infinity;
      let long = Infinity;
      for (let round = 0; round < 5; round++) {
        short = Math.min(short, timeEach(length));
        long = Math.min(long, timeEach(length * 4));
      }

      return long / short;
    }

    // Read over again after each token taken out, either would take time in the square of how deep it nests.
    it.each([
      ['tokens nested in labels', (n: number) => `${'<'.repeat(n / 4)}@x${'|a>'.repeat(n / 4)}`, '@a'],
      ['tokens nested as ids', (n: number) => `${'<'.repeat(n / 2)}@x${'>'.repeat(n / 2)}`, '@x'],
      ['what is nested as tokens are', (n: number) => `${'<'.repeat(n / 2)}@x y${'>'.repeat(n / 2)}`, NESTED],
    ])('resolves %s in time in proportion to how many there are', (_, message, rendered) => {
      expect(render(message(4_000))).toBe(rendered);
      expect(growth((n) => render(message(n)), 4_000)).toBeLessThan(8);
    });
  });

  describe('what is written, read back', () => {
    const written = jest.mocked(serializeMarkdown);

    it.each([
      ['a heading', '# hi @B <@ana>'],
      ['an image', 'hi ![B](https://t.example/x.png) <@ana>'],
      ['raw HTML', 'hi <b>@B</b> <@ana>'],
      ['a link to an address no message may link to', 'hi [@B](javascript:alert(1)) <@ana>'],
      ['a task box', '- [x] hi @B <@ana>'],
      ['lists nested 5 deep', '- - - - - hi @B <@ana>'],
      ['quotes nested 5 deep', '> > > > > hi @B <@ana>'],
      ['a mention of someone who cannot read the chat', 'hi <@bob> <@ana>'],
      ['a token with a label', 'hi <@bob|B> <@ana>'],
      ['a token in the title of a link', 'hi [@B](https://x.com "<@ana>") <@ana>'],
      ['a mention of someone else in the address of a link', 'hi <@ana> [@B](https://x.com/<@bob>)'],
      ['a mention that is read as part of a bare address', String.raw`hi https\://x.com/@B<@ana>`],
      ['a token spelled with character references', 'hi &lt;@bob|B&gt; <@ana>'],
      ['a token once a link in a link is its text', 'hi <@ana> [<@cy|<m@x.com>>](https://x.com)'],
      ['a mention of a reader that no read by pattern finds', 'hi @B &lt;@ana&gt;'],
      ['a mention of a reader only in the label of a link reference', 'hi [@B][<@ana>]\n\n[<@ana>]: https://x.com'],
      ['a mention of a reader it did not keep', 'hi @B <@ana> and <@cy>'],
      ['a mention of another reader than it kept', 'hi @B <@cy>'],
      ['no mention of a reader it kept', 'hi @B'],
      ['a mention of a reader it kept, as code', 'hi @B `<@ana>`'],
      ['lists nested deeper than is parsed', `${TOO_DEEP}hi @B <@ana>`],
      ['more text than is parsed', `hi @B <@ana> ${'x'.repeat(20_000)}`],
    ])('keeps the message as plain text when it holds %s', (_, markdown) => {
      written.mockReturnValueOnce(markdown);

      expect(render('hi <@bob|B> *x* <@ana>', new Set(['ana', 'cy']))).toBe(String.raw`hi @B \*x\* @ana`);
    });

    it.each([
      ['the mention of a reader', 'hi <@ana>'],
      ['what only starts as a token', 'hi <@ana> <@bob|*B*> and <@cy'],
      ['what only starts as a token, in an address', 'hi <@ana> [@B](https://x.com/<@bob)'],
      ['what only starts as a token, after a bare address', String.raw`hi <@ana> www\.x.com/<@B`],
      ['a token in code', 'hi <@ana> `<@bob|B>`'],
      ['a token in a code block', '<@ana>\n\n```js <@bob>\n<@bob|B>\n```'],
      ['a token that starts in code', 'hi <@ana> `<@bob|B`>'],
      ['a bare address a link may not have', 'hi <@ana> http://example.com:99999'],
    ])('keeps what was written when it holds %s', (_, markdown) => {
      written.mockReturnValueOnce(markdown);

      expect(render('hi <@bob|B> *x* <@ana>')).toBe(markdown);
    });

    it('renders nothing when the plain text reads back as more than text, too', () => {
      written.mockReturnValueOnce('# hi').mockReturnValueOnce('# hi');

      expect(render('hi <@bob|B>')).toBe('');
    });
  });

  describe('a tree too deep for the tree code to recurse into', () => {
    const tooDeep = (): never => {
      throw new RangeError('Maximum call stack size exceeded');
    };

    const bug = (): never => {
      throw new TypeError('bug');
    };

    it('reads the message as plain text when reading it exhausts the stack', () => {
      jest.mocked(parseMarkdown).mockImplementationOnce(tooDeep);
      const prepared = prepareChatMarkdown('*hi* <@bob|B> <@ana|A>');

      expect(prepared.mentionIds).toEqual(['bob', 'ana']);
      expect(prepared.render(ANA).body).toBe(String.raw`\*hi\* @B <@ana>`);
    });

    it('keeps the message as plain text when writing it exhausts the stack', () => {
      jest.mocked(serializeMarkdown).mockImplementationOnce(tooDeep);

      expect(render('*hi* <@bob|B> <@ana|A>')).toBe(String.raw`\*hi\* @B @A`);
    });

    it('keeps the message as plain text when reading it back exhausts the stack', () => {
      const prepared = prepareChatMarkdown('*hi* <@bob|B> <@ana|A>');
      jest.mocked(parseMarkdown).mockImplementationOnce(tooDeep);

      expect(prepared.render(ANA).body).toBe(String.raw`\*hi\* @B @A`);
    });

    it('throws any other error on, from reading and from writing', () => {
      jest.mocked(parseMarkdown).mockImplementationOnce(bug);
      expect(() => prepareChatMarkdown('hi <@bob|B>')).toThrow(TypeError);

      const prepared = prepareChatMarkdown('hi <@bob|B>');
      jest.mocked(serializeMarkdown).mockImplementationOnce(bug);
      expect(() => prepared.render(ANA)).toThrow(TypeError);
    });
  });

  describe.each(ALL)('what is stored of %s', (_, markdown) => {
    const prepared = prepareChatMarkdown(markdown);

    it.each([
      ['nobody', NOBODY],
      ['one reader', ANA],
      ['everybody', EVERYBODY],
    ])('names only who it may, with %s to read it', (_, readers) => {
      const { body: stored, mentionIds } = prepared.render(readers);
      const kept = prepared.mentionIds.filter((id) => readers.has(id));

      expect([...mentionIds].sort()).toEqual([...prepareChatMarkdown(stored).mentionIds].sort());

      expect([...new Set(storedOutsideCode(stored))].sort()).toEqual([...kept].sort());
      // In the order the stored body names them, which the sorted checks don't hold.
      expect(mentionIds).toEqual([...new Set(storedOutsideCode(stored))]);
      expect(tokensInText(stored).filter((token) => !kept.some((id) => token === `<@${id}>`))).toEqual([]);
      expect([...storedMentionIds(stored)].sort()).toEqual([...kept].sort());
    });

    // chat.spec.ts holds holdsOnlyChat to a list of its own.
    it('holds only what a chat message may', () => {
      expect(holdsOnlyChat(parseMarkdown(prepared.render(ANA).body))).toBe(true);
    });

    it('is the same each time, and when what is stored is sent again', () => {
      const stored = prepared.render(ANA).body;

      expect(prepared.render(ANA).body).toBe(stored);
      expect(render(stored)).toBe(stored);
    });
  });
});

describe('storedMentionIds (#1545)', () => {
  it('lists each id once, in order', () => {
    expect(storedMentionIds('a <@bob> b <@ana>, <@bob>')).toEqual(['bob', 'ana']);
  });

  it('reads only tokens as they are stored', () => {
    expect(storedMentionIds(`<@ana|A> <@> <@a b> <@${LONG_ID}> @bob <bob>`)).toEqual([]);
    expect(storedMentionIds(`<@${'a'.repeat(64)}>`)).toEqual(['a'.repeat(64)]);
  });

  // Code is stored as it was sent, and a mention in it names nobody, so a
  // user spelled there is no mention of theirs (#1545).
  it.each([
    ['inline code', '`<@bob>` and <@ana>'],
    ['a fenced code block', '```\n<@bob>\n```\n\n<@ana>'],
    ['a tilde fence', '~~~\n<@bob>\n~~~\n\n<@ana>'],
    ['an indented code block', '    <@bob>\n\n<@ana>'],
    ['code in a list', '- `<@bob>`\n- <@ana>'],
  ])('lists no id that %s spells', (_, stored) => {
    expect(storedMentionIds(stored)).toEqual(['ana']);
  });

  it('lists an id escaped as text, which is stored only where a send kept it', () => {
    expect(storedMentionIds('\\<@bob>')).toEqual(['bob']);
  });

  it('parses only text that spells an id as stored', () => {
    jest.mocked(parseMarkdown).mockClear();

    expect(storedMentionIds('*hi* @ana <@ana|A>')).toEqual([]);
    expect(parseMarkdown).not.toHaveBeenCalled();
  });

  it('names nobody in text over the bound on what is parsed, or too deep to read', () => {
    expect(storedMentionIds(`<@ana> ${'*a* '.repeat(100_000)}`)).toEqual([]);

    jest.mocked(parseMarkdown).mockImplementationOnce(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });
    expect(storedMentionIds('<@ana>')).toEqual([]);
  });

  it('lists nothing for text that names nobody', () => {
    expect(storedMentionIds('')).toEqual([]);
    expect(storedMentionIds('hi')).toEqual([]);
  });
});
