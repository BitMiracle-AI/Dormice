import { describe, expect, it } from 'vitest';
import { entryInfoJson } from '../e2b/envd/filesystem';
import { entryFromFindRecord } from './docker-scripts';

/**
 * The listing's wire format, from find's record to envd's EntryInfo. The
 * script itself runs only inside a sandbox (the contract suite); what it
 * prints is parsed here.
 */
describe('a listing entry, from find to the wire', () => {
  const record = (kind: string, path: string) =>
    `${kind}\t4096\t1763600000.5\t755\tuser\tuser\t${path}`;

  it('a link says so: typed by its target, and carrying where it leads as a path', () => {
    const relative = entryFromFindRecord(
      record('d', '/home/user/project/latest'),
      'runs/2026-11-20',
    );
    expect(relative).toMatchObject({
      type: 'dir',
      name: 'latest',
      symlinkTarget: '/home/user/project/runs/2026-11-20',
    });
    // A link back to an ancestor: what a walker must be able to tell
    // from a directory to descend into.
    expect(
      entryFromFindRecord(record('d', '/home/user/project/self'), '.')
        .symlinkTarget,
    ).toBe('/home/user/project');
    expect(
      entryFromFindRecord(record('f', '/usr/bin/python'), '/usr/bin/python3.12')
        .symlinkTarget,
    ).toBe('/usr/bin/python3.12');
    expect(entryInfoJson(relative)).toMatchObject({
      type: 'FILE_TYPE_DIRECTORY',
      symlinkTarget: '/home/user/project/runs/2026-11-20',
    });
  });

  it('what is not a link carries no such field, on either side', () => {
    const plain = entryFromFindRecord(record('d', '/home/user/project'), '');
    expect('symlinkTarget' in plain).toBe(false);
    expect('symlinkTarget' in entryInfoJson(plain)).toBe(false);
    expect('symlinkTarget' in entryFromFindRecord(record('f', '/a'))).toBe(
      false,
    );
  });

  it("a path keeps its own tabs, and a link's text its own", () => {
    const entry = entryFromFindRecord(record('f', '/home/user/a\tb'), 'c\td');
    expect(entry.path).toBe('/home/user/a\tb');
    expect(entry.symlinkTarget).toBe('/home/user/c\td');
  });
});
