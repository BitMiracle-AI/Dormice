import { decodeListCursor, encodeListCursor } from '@dormice/shared';
import { describe, expect, it } from 'vitest';
import { mergePages } from './cursor';

// The E2B list's cursor and the page the gateway draws across nodes — pure.

const item = (id: string, startedAt: string) => ({ sandboxID: id, startedAt });

describe('the cursor', () => {
  it('names the last sandbox of a page, and refuses anything else', () => {
    const last = item('b3', '2026-09-15T00:03:00.000Z');
    expect(decodeListCursor(encodeListCursor(last))).toEqual(last);
    expect(decodeListCursor('')).toBeNull();
    expect(decodeListCursor('12')).toBeNull();
    expect(decodeListCursor('garbage')).toBeNull();
    expect(decodeListCursor('not a date~b3')).toBeNull();
    expect(decodeListCursor('2026-09-15T00:03:00.000Z~')).toBeNull();
  });
});

describe('mergePages', () => {
  it('draws one page newest first across nodes, and the cursor is the last sandbox it gave', () => {
    const b = {
      items: [
        item('b3', '2026-09-15T00:03:00Z'),
        item('b1', '2026-09-15T00:01:00Z'),
      ],
      more: false,
    };
    const c = { items: [item('c2', '2026-09-15T00:02:00Z')], more: false };
    const first = mergePages([b, c], 2);
    expect(first.items.map((i) => i.sandboxID)).toEqual(['b3', 'c2']);
    expect(first.next).toBe(encodeListCursor(c.items[0] ?? item('', '')));
    // The next page: each node answers what it holds after c2.
    const second = mergePages(
      [
        { items: [b.items[1] as (typeof b.items)[number]], more: false },
        { items: [], more: false },
      ],
      2,
    );
    expect(second.items.map((i) => i.sandboxID)).toEqual(['b1']);
    expect(second.next).toBeNull();
  });

  it('a node that said it had more beyond the page it sent keeps the cursor alive even when the page took all of it', () => {
    const b = { items: [item('b9', '2026-09-15T00:09:00Z')], more: true };
    const page = mergePages([b], 5);
    expect(page.items).toHaveLength(1);
    expect(page.next).toBe(encodeListCursor(b.items[0] ?? item('', '')));
  });

  it('equal timestamps order by id, the same every time', () => {
    const at = '2026-09-15T00:00:00Z';
    const page = mergePages(
      [
        { items: [item('m', at), item('a', at)], more: false },
        { items: [item('k', at)], more: false },
      ],
      10,
    );
    expect(page.items.map((i) => i.sandboxID)).toEqual(['a', 'k', 'm']);
    expect(page.next).toBeNull();
  });
});
