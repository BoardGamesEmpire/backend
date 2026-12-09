import { OutputLines } from './output-lines';
import { PLUGIN_PROCESS_MAX_LINE_BYTES } from './protocol';

const TRUNCATED = '… [truncated]';

const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');

describe("the lines of a plugin process's output (#197)", () => {
  let lines: string[];
  let output: OutputLines;

  beforeEach(() => {
    lines = [];
    output = new OutputLines((line) => lines.push(line));
  });

  it('hands over each line as it ends', () => {
    output.push(Buffer.from('first\nsecond\nthi'));

    expect(lines).toEqual(['first', 'second']);
  });

  it('joins a line that arrives in pieces', () => {
    output.push(Buffer.from('one '));
    output.push(Buffer.from('line'));
    output.push(Buffer.from(' in three\nnext'));

    expect(lines).toEqual(['one line in three']);
  });

  it('hands over the last line when the output ends without a newline', () => {
    output.push(Buffer.from('first line\nlast words'));
    output.end();

    expect(lines).toEqual(['first line', 'last words']);
  });

  it('ends once, however often it is told to', () => {
    output.push(Buffer.from('last words'));
    output.end();
    output.end();
    output.push(Buffer.from('after the end\n'));

    expect(lines).toEqual(['last words']);
  });

  it('leaves out empty lines and a carriage return before the newline', () => {
    output.push(Buffer.from('windows\r\n\n\r\nunix\n'));

    expect(lines).toEqual(['windows', 'unix']);
  });

  it('keeps a character the pieces split', () => {
    const bytes = Buffer.from('naïve café\n');
    const middleOfCharacter = bytes.indexOf(0xc3) + 1;

    output.push(bytes.subarray(0, middleOfCharacter));
    output.push(bytes.subarray(middleOfCharacter));

    expect(lines).toEqual(['naïve café']);
  });

  it('leaves a line of exactly 16 KiB whole', () => {
    const line = 'x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES);

    output.push(Buffer.from(`${line}\n`));

    expect(lines).toEqual([line]);
  });

  it('cuts a line past 16 KiB, its mark included, and drops the rest up to the next newline', () => {
    output.push(Buffer.from('x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES + 1)));
    output.push(Buffer.from('y'.repeat(500_000)));
    output.push(Buffer.from('still the same line\nthe next line\n'));

    expect(lines).toHaveLength(2);
    expect(bytesOf(lines[0] ?? '')).toBe(PLUGIN_PROCESS_MAX_LINE_BYTES);
    expect(lines[0]).toBe('x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES - bytesOf(TRUNCATED)) + TRUNCATED);
    expect(lines[1]).toBe('the next line');
  });

  it('hands over a line it cut as soon as it passes the cap, without waiting for its end', () => {
    output.push(Buffer.from('x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES * 2)));

    expect(lines).toHaveLength(1);

    output.end();

    expect(lines).toHaveLength(1);
  });

  // One byte past the cap that isn't a carriage return already says the
  // line is too long; a child that then goes quiet still has it logged (#197).
  it('hands over a line at the first byte past the cap, unless that byte is a carriage return', () => {
    output.push(Buffer.from('x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES + 1)));

    expect(lines).toEqual(['x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES - bytesOf(TRUNCATED)) + TRUNCATED]);

    output.push(Buffer.from('\n'));
    output.push(Buffer.from(`${'y'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES)}\r`));

    expect(lines).toHaveLength(1);

    output.push(Buffer.from('\n'));

    expect(lines).toEqual([
      'x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES - bytesOf(TRUNCATED)) + TRUNCATED,
      'y'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES),
    ]);
  });

  it('cuts a line of many small pieces at the same place', () => {
    const piece = Buffer.from('x'.repeat(1_000));
    for (let sent = 0; sent < 64; sent += 1) {
      output.push(piece);
    }

    output.push(Buffer.from('\n'));

    expect(lines).toEqual(['x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES - bytesOf(TRUNCATED)) + TRUNCATED]);
  });

  it('never cuts a character in half, and never passes the cap for bytes that are not text', () => {
    output.push(Buffer.from(`${'é'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES)}\n`));
    output.push(Buffer.alloc(PLUGIN_PROCESS_MAX_LINE_BYTES, 0xff));
    output.push(Buffer.from('\n'));

    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(bytesOf(line)).toBeLessThanOrEqual(PLUGIN_PROCESS_MAX_LINE_BYTES);
      expect(line.endsWith(TRUNCATED)).toBe(true);
    }

    expect(lines[0]?.slice(0, -TRUNCATED.length)).toMatch(/^é+$/);
  });
});
