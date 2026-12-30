import { describe, expect, it } from 'vitest';
import { editableTextOf } from './preview';

const bytes = (...values: number[]) => Uint8Array.from(values);
const utf8 = (text: string) => new TextEncoder().encode(text);

describe('what the workbench opens in its editor', () => {
  it('UTF-8 text, which encodes back to the bytes it came from — a byte-order mark included', () => {
    for (const original of [
      utf8('名字=张三\n'),
      utf8('plain ascii\n'),
      bytes(0xef, 0xbb, 0xbf, ...utf8('a=1\n')),
      bytes(),
    ]) {
      const text = editableTextOf(original);
      expect(text).not.toBeNull();
      expect(utf8(text as string)).toEqual(original);
    }
  });

  it('nothing that is not UTF-8: a save would write the replacement characters back and the original would be gone', () => {
    // "name=张三" as a spreadsheet export in GBK writes it, "Café" in
    // Latin-1, and bytes that are no text at all.
    expect(
      editableTextOf(
        bytes(0x6e, 0x61, 0x6d, 0x65, 0x3d, 0xd5, 0xc5, 0xc8, 0xfd),
      ),
    ).toBeNull();
    expect(editableTextOf(bytes(0x43, 0x61, 0x66, 0xe9, 0x0a))).toBeNull();
    expect(editableTextOf(bytes(0x80, 0x81, 0x82))).toBeNull();
  });

  it('nothing with a NUL in it, valid UTF-8 though a NUL is', () => {
    expect(editableTextOf(bytes(0x61, 0x00, 0x62))).toBeNull();
  });
});
