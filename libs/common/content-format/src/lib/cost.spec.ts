import type { Link, Nodes, PhrasingContent, Root, RootContent } from 'mdast';
import { isTooCostlyToWrite } from './cost';
import { serializeMarkdown } from './markdown';

/**
 * A node that holds others. What it holds isn't checked against its type,
 * since HTML converts to what Markdown's own content model doesn't allow.
 */
function holding<T extends Nodes = RootContent>(type: T['type'], ...children: readonly unknown[]): T {
  return { type, children } as unknown as T;
}

const root = (...children: RootContent[]): Root => ({ type: 'root', children });
const text = (value: string): PhrasingContent => ({ type: 'text', value });
const strong = (...children: PhrasingContent[]): PhrasingContent => holding<PhrasingContent>('strong', ...children);
const emphasis = (...children: PhrasingContent[]): PhrasingContent => holding<PhrasingContent>('emphasis', ...children);
const struck = (...children: PhrasingContent[]): PhrasingContent => holding<PhrasingContent>('delete', ...children);
const paragraph = (...children: PhrasingContent[]): RootContent => holding('paragraph', ...children);
const item = (...children: RootContent[]): RootContent => holding('list', holding('listItem', ...children));
const lineBreak: PhrasingContent = { type: 'break' };

const link = (url: string, ...children: PhrasingContent[]): PhrasingContent => ({
  ...holding<Link>('link', ...children),
  url,
});

const times = <T>(count: number, ...nodes: T[]): T[] =>
  Array.from({ length: count }, () => structuredClone(nodes)).flat();

/** Text in so much strong, each in the next. */
const nested = (depth: number): PhrasingContent => (depth === 0 ? text('a') : strong(nested(depth - 1)));

describe('isTooCostlyToWrite', () => {
  const isCostly = (...children: PhrasingContent[]) => isTooCostlyToWrite(root(paragraph(...children)));

  describe('tangled formatting', () => {
    it('counts a phrase once for each formatting it is in, itself included', () => {
      // 1 + 2 + … + 27 is 378. All there is comes to a little over that, for the text.
      expect(isCostly(nested(27))).toBe(false);
      expect(isCostly(nested(28))).toBe(true);
    });

    it('counts what else is in the paragraph, for each formatting it is in', () => {
      expect(isCostly(nested(27), ...times(452, lineBreak))).toBe(false);
      expect(isCostly(nested(27), ...times(453, lineBreak))).toBe(true);
      expect(isCostly(strong(...times(264, lineBreak)), text(' '), nested(27))).toBe(false);
      expect(isCostly(strong(...times(265, lineBreak)), text(' '), nested(27))).toBe(true);
    });

    it('counts a block in formatting as a piece of it', () => {
      const blocks = times(264, item(paragraph(text('')))) as never[];

      expect(isCostly(strong(...blocks.slice(0, 200)), text(' '), nested(27))).toBe(false);
      expect(isCostly(strong(...blocks), text(' '), nested(27))).toBe(true);
    });

    it('counts other formatting in the paragraph', () => {
      const bold = (count: number) => times(count, strong(text('a')), text(' '));

      expect(isCostly(...bold(1_000))).toBe(false);
      expect(isCostly(...bold(33), nested(27))).toBe(false);
      expect(isCostly(...bold(34), nested(27))).toBe(true);
      expect(isCostly(nested(27), ...bold(34))).toBe(true);
    });

    it.each<[string, PhrasingContent[]]>([
      ['bold', [strong(text('a'))]],
      ['bold with the same beside it', [strong(text('a')), strong(text('b'))]],
      [
        'bold, italic and struck through, beside each other',
        [strong(text('a')), emphasis(text('b')), struck(text('c'))],
      ],
      ['bold with italics in it', [strong(text('a'), emphasis(text('b')), text('c'))]],
      ['bold, italic and struck through, in each other', [emphasis(strong(struck(text('a'))))]],
      ['bold in italics, with strikethrough beside it', [emphasis(strong(text('a'))), struck(text('b'))]],
      ['bold with text and italics in it', [strong(text('a'), ...times(9, emphasis(text('b')), text('c')))]],
      ['bold, doubled', [strong(strong(text('a')))]],
      ['bold, doubled, with italics beside it', [strong(strong(text('a'))), emphasis(text('b'))]],
      ['a bold link', [strong(link('https://example.com', text('a')))]],
      ['a link with bold in it', [link('https://example.com', strong(text('a')))]],
    ])('counts no phrase that is %s as tangled', (_, phrase) => {
      const between: PhrasingContent[] = [
        text('b'),
        lineBreak,
        { type: 'inlineCode', value: 'b' },
        { type: 'image', url: 'https://example.com' },
        link('https://example.com', text('b')),
      ];

      for (const node of between) {
        expect(isCostly(...times(300, ...phrase, node))).toBe(false);
      }
    });

    it.each<[string, PhrasingContent[]]>([
      ['four beside each other', [strong(text('a')), emphasis(text('b')), strong(text('c')), struck(text('d'))]],
      ['three in another', [strong(emphasis(text('a')), struck(text('b')), emphasis(text('c')))]],
      ['two beside two', [strong(emphasis(text('a'))), emphasis(strong(text('b')))]],
      ['bold in bold', [strong(text('a'), strong(text('b')))]],
      ['bold in bold, with italics beside it', [strong(text('a'), strong(text('b'))), emphasis(text('c'))]],
      ['bold in bold, with text either side', [strong(text('a'), strong(text('b')), text('c'))]],
      [
        'four in all, two of them side by side',
        [strong(text('a'), emphasis(text('b')), struck(text('c')), text('d'), emphasis(text('e')))],
      ],
      [
        'four in all, around one with text either side',
        [strong(struck(text('a')), text('b'), emphasis(text('c')), text('d'), struck(text('e')), emphasis(text('f')))],
      ],
      [
        'two in another with text either side, in a fourth',
        [strong(text('a'), emphasis(struck(text('b')), struck(text('c'))), text('d'))],
      ],
      ['bold, tripled', [strong(strong(strong(text('a'))))]],
      ['bold, doubled, after italics', [emphasis(text('a')), strong(strong(text('b')))]],
      ['italics in italics', [emphasis(text('a'), emphasis(text('b')))]],
      ['strikethrough in strikethrough', [struck(text('a'), struck(text('b')))]],
      ['bold in italics in bold', [strong(emphasis(strong(text('a'))))]],
      ['bold in a link in bold', [strong(link('https://example.com', text('a'), strong(text('b'))))]],
      ['bold in a block in bold', [strong(text('a'), item(paragraph(text('b'))) as never, strong(text('c')))]],
      ['four with only empty text between', times(2, strong(text('a')), text(''), emphasis(text('b')), text(''))],
    ])('counts phrases that are %s as tangled', (_, phrase) => {
      expect(isCostly(...times(25, ...phrase, text(' ')))).toBe(false);
      expect(isCostly(...times(200, ...phrase, text(' ')))).toBe(true);
    });

    it('counts phrases that touch or nest beside tangled ones, and no others', () => {
      const tangled = [nested(4), text(' ')];
      const touching = times(300, strong(text('a')), emphasis(text('b')), text(' '));
      const nesting = times(300, strong(text('a'), emphasis(text('b'))), text(' '));
      const apart = times(300, strong(text('a')), text(' '), emphasis(text('b')), text(' '));

      for (const phrases of [touching, nesting, apart]) {
        expect(isCostly(...phrases)).toBe(false);
      }

      expect(isCostly(...tangled, ...touching)).toBe(true);
      expect(isCostly(...nesting, ...tangled)).toBe(true);
      expect(isCostly(...tangled, ...apart)).toBe(false);
      expect(isTooCostlyToWrite(root(paragraph(...tangled), paragraph(...touching)))).toBe(false);
    });

    it.each<[string, (phrase: PhrasingContent) => RootContent]>([
      ['paragraph', (phrase) => paragraph(phrase)],
      ['heading', (phrase) => holding('heading', phrase)],
      ['list item', (phrase) => item(paragraph(phrase))],
      ['list item with no paragraph', (phrase) => item(phrase)],
      ['cell', (phrase) => holding('table', holding('tableRow', holding('tableCell', phrase)))],
    ])('counts each %s apart, and adds them up', (_, block) => {
      // 1 + 2 + … + 20 is 210, and 3 times 210 by 211.3 is 133,119.
      expect(isTooCostlyToWrite(root(...times(3, block(nested(20)))))).toBe(false);
      expect(isTooCostlyToWrite(root(...times(4, block(nested(20)))))).toBe(true);
    });
  });

  describe('how much phrasing there is', () => {
    it('counts each piece', () => {
      expect(isCostly(...times(13_333, lineBreak))).toBe(false);
      expect(isCostly(...times(13_334, lineBreak))).toBe(true);
      expect(isTooCostlyToWrite(root(...times(6_666, paragraph(lineBreak, text('')))))).toBe(false);
      expect(isTooCostlyToWrite(root(...times(6_667, paragraph(lineBreak, text('')))))).toBe(true);
      expect(isCostly(...times(4_444, strong(lineBreak), lineBreak))).toBe(false);
      expect(isCostly(...times(4_445, strong(lineBreak), lineBreak))).toBe(true);
    });

    it("counts an image's alt text as a link's", () => {
      const image = (alt: string | null): PhrasingContent => ({ type: 'image', url: '', alt });

      expect(isCostly(image('a* '.repeat(2_262)))).toBe(false);
      expect(isCostly(image('a* '.repeat(2_263)))).toBe(true);
      expect(isCostly(image('a b '.repeat(4_900)))).toBe(false);
      expect(isCostly(image(null))).toBe(false);
    });

    it('counts what is in a link by its square too', () => {
      expect(isCostly(link('', ...times(3_800, lineBreak)))).toBe(false);
      expect(isCostly(link('', ...times(3_850, lineBreak)))).toBe(true);
      expect(isCostly(link('', text('a* '.repeat(2_262))))).toBe(false);
      expect(isCostly(link('', text('a* '.repeat(2_263))))).toBe(true);
      expect(isCostly(link('', text('a b '.repeat(4_900))))).toBe(false);
      expect(isCostly(text('a* '.repeat(6_000)), link('', text('a')))).toBe(false);
      expect(isCostly(...times(2, link('', ...times(2_500, lineBreak))))).toBe(false);
      expect(isCostly(...times(2, link('', ...times(3_000, lineBreak))))).toBe(true);
    });
  });

  describe('blocks in phrasing', () => {
    it.each(['heading', 'paragraph', 'tableCell', 'strong', 'emphasis', 'delete', 'link', 'linkReference'] as const)(
      'allows them three deep in a %s, and no deeper',
      (type) => {
        const levels = (count: number): RootContent =>
          item({ ...holding<Link>(type as 'link', text('a'), ...(count === 0 ? [] : [levels(count - 1)])), url: '' });

        expect(isTooCostlyToWrite(root(levels(3)))).toBe(false);
        expect(isTooCostlyToWrite(root(levels(4)))).toBe(true);
      },
    );

    it('counts a block that holds nothing', () => {
      const code: RootContent = { type: 'code', value: 'a' };
      const heading = (...children: RootContent[]): RootContent => holding('heading', ...children);

      expect(isTooCostlyToWrite(root(heading(heading(heading(code)))))).toBe(false);
      expect(isTooCostlyToWrite(root(heading(heading(heading(heading(code))))))).toBe(true);
    });

    it('does not count blocks in blocks', () => {
      const quotes = (depth: number): RootContent =>
        depth === 0 ? paragraph(text('a')) : holding('blockquote', item(quotes(depth - 1)));

      expect(isTooCostlyToWrite(root(quotes(20)))).toBe(false);
    });

    it('doubles what is in them, for each level', () => {
      const heading = (...children: RootContent[]): RootContent => holding('heading', text('a'), ...children);
      const inOne = heading(paragraph(nested(20)));

      expect(isTooCostlyToWrite(root(inOne))).toBe(false);
      expect(isTooCostlyToWrite(root(inOne, paragraph(nested(20))))).toBe(false);
      expect(isTooCostlyToWrite(root(inOne, inOne))).toBe(true);
      expect(isTooCostlyToWrite(root(heading(inOne)))).toBe(true);
      expect(isTooCostlyToWrite(root(heading(paragraph(...times(6_600, lineBreak)))))).toBe(false);
      expect(isTooCostlyToWrite(root(heading(paragraph(...times(6_700, lineBreak)))))).toBe(true);
    });
  });

  describe('what would come out longer than 20,000 characters', () => {
    const isTooLong = (...children: RootContent[]) => isTooCostlyToWrite(root(...children));

    it.each<[string, (length: number) => RootContent]>([
      ['text', (length) => paragraph(text('a'.repeat(length)))],
      ['code', (length) => ({ type: 'code', value: 'a'.repeat(length) })],
      ['inline code', (length) => paragraph({ type: 'inlineCode', value: 'a'.repeat(length) })],
      ["an image's alt text", (length) => paragraph({ type: 'image', url: '', alt: 'a'.repeat(length) })],
      ["an image's address", (length) => paragraph({ type: 'image', url: 'a'.repeat(length) })],
      ["an image's title", (length) => paragraph({ type: 'image', url: '', title: 'a'.repeat(length) })],
      ["a definition's address", (length) => ({ type: 'definition', identifier: 'a', url: 'a'.repeat(length) })],
      [
        "a definition's title",
        (length) => ({ type: 'definition', identifier: 'a', url: '', title: 'a'.repeat(length) }),
      ],
      ["a link's address", (length) => paragraph(link('a'.repeat(length + 7), text('a')))],
      ["a link's text", (length) => paragraph(link('a', text('a'.repeat(length))))],
      [
        "a link's title",
        (length) => paragraph({ type: 'link', url: '', title: 'a'.repeat(length - 1), children: [text('a')] }),
      ],
      [
        'text in blocks in blocks',
        (length) => holding('blockquote', item(paragraph(strong(text('a'.repeat(length)))))),
      ],
    ])('counts %s', (_, block) => {
      expect(isTooLong(block(20_000))).toBe(false);
      expect(isTooLong(block(20_001))).toBe(true);
    });

    it('adds up what is in each block', () => {
      expect(isTooLong(...times(2, paragraph(text('a'.repeat(10_000)))))).toBe(false);
      expect(isTooLong(...times(2, paragraph(text('a'.repeat(10_001)))))).toBe(true);
    });

    it("counts two characters for each of a table's cells, beside what is in it", () => {
      const table = (...cells: RootContent[]): RootContent => holding('table', holding('tableRow', ...cells));
      const cell = (...children: PhrasingContent[]): RootContent => holding('tableCell', ...children);

      expect(isTooLong(table(...times(10_000, cell())))).toBe(false);
      expect(isTooLong(table(...times(10_001, cell())))).toBe(true);
      expect(isTooLong(table(...times(100, cell(text('a'.repeat(198))))))).toBe(false);
      expect(isTooLong(table(...times(100, cell(text('a'.repeat(198)))), cell()))).toBe(true);
      expect(serializeMarkdown(root(table(...times(3, cell()), cell(text('a'))))).split('\n')[0]).toBe('| | | | a |');
    });

    it.each<[string, PhrasingContent[]]>([
      ['a link to its own text twice', times(500, link('https://example.com', text('https://example.com')), text(' '))],
      [
        'a link to an email address twice',
        times(600, link('mailto:ab@example.com', text('ab@example.com')), text(' ')),
      ],
      ['a link with nothing in it', times(500, link('a'.repeat(100)))],
    ])('does not count %s', (_, children) => {
      expect(isCostly(...children)).toBe(false);
      expect(serializeMarkdown(root(paragraph(...children))).length).toBeLessThanOrEqual(20_000);
    });
  });
});
