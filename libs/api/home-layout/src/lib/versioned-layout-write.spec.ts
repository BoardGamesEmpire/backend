import { Prisma } from '@bge/database';
import { CodedHttpException } from '@bge/i18n';
import type { HomeLayoutEntry } from './home-layout-entries';
import type { StoredLayout } from './home-layout.view';
import type { VersionedLayoutOps } from './versioned-layout-write';
import { removeLayout, replaceLayout } from './versioned-layout-write';

const A: HomeLayoutEntry[] = [{ hidden: false, id: 'core.stats' }];
const B: HomeLayoutEntry[] = [{ hidden: true, id: 'core.stats' }];

/**
 * An in-memory layout row behind the ops, with hooks to make another device's
 * write land between this write's read and its own. Its versions come from a
 * counter that a removal doesn't reset, as the database's sequence does.
 */
class FakeLayout implements VersionedLayoutOps {
  row: StoredLayout | null;
  readonly calls: string[] = [];

  /** Runs once, just before `create` or `updateIf` or `deleteIf`: another device's write. */
  interleave: (() => void) | null = null;

  /** Runs just after `updateIf` writes: another device's write landing before this call returns. */
  afterWrite: (() => void) | null = null;

  private lastVersion: number;

  constructor(row: StoredLayout | null = null) {
    this.row = row;
    this.lastVersion = row?.version ?? 0;
  }

  async create(entries: HomeLayoutEntry[]): Promise<StoredLayout> {
    this.calls.push('create');
    this.runInterleave();
    if (this.row) {
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        clientVersion: 'test',
        code: 'P2002',
      });
    }

    this.row = { entries, id: 'layout-1', updatedAt: new Date(), version: this.nextVersion() };
    return this.row;
  }

  async deleteIf(baseVersion: number): Promise<boolean> {
    this.calls.push(`deleteIf(${baseVersion})`);
    this.runInterleave();
    if (this.row?.version !== baseVersion) {
      return false;
    }

    this.row = null;
    return true;
  }

  async read(): Promise<StoredLayout | null> {
    return this.row;
  }

  async updateIf(baseVersion: number, entries: HomeLayoutEntry[]): Promise<StoredLayout | null> {
    this.calls.push(`updateIf(${baseVersion})`);
    this.runInterleave();
    if (this.row?.version !== baseVersion) {
      return null;
    }

    const written = { entries, id: 'layout-1', updatedAt: new Date(), version: this.nextVersion() };
    this.row = written;
    this.afterWrite?.();
    return written;
  }

  private nextVersion(): number {
    this.lastVersion = Math.max(this.lastVersion, this.row?.version ?? 0) + 1;
    return this.lastVersion;
  }

  private runInterleave(): void {
    const interleave = this.interleave;
    this.interleave = null;
    interleave?.();
  }
}

const at = (entries: HomeLayoutEntry[], version: number): StoredLayout => ({
  entries,
  id: 'layout-1',
  updatedAt: new Date('2026-12-17T12:00:00.000Z'),
  version,
});

/** The 409 a promise rejects with, as its response body. */
async function conflictOf(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  const error = await promise.then(
    () => {
      throw new Error('expected a 409');
    },
    (rejection: unknown) => rejection,
  );

  expect(error).toBeInstanceOf(CodedHttpException);
  const coded = error as CodedHttpException;
  expect(coded.getStatus()).toBe(409);
  const body = coded.getResponse() as Record<string, unknown>;
  expect(body['code']).toBe('HOME_LAYOUT_CHANGED');
  return body;
}

describe('replaceLayout', () => {
  it('creates the first layout at version 1 when the client expects none (#1830)', async () => {
    const layout = new FakeLayout();

    await expect(replaceLayout(layout, A, null)).resolves.toMatchObject({
      before: null,
      layout: { entries: A, version: 1 },
      written: true,
    });
    expect(layout.calls).toEqual(['create']);
  });

  it('refuses a first write when a layout already exists with other entries (#1830)', async () => {
    const layout = new FakeLayout(at(B, 2));

    const body = await conflictOf(replaceLayout(layout, A, null));

    expect(body['current']).toMatchObject({ entries: B, version: 2 });
    expect(layout.calls).toEqual([]);
  });

  it.each([
    ['null', null],
    ['a stale version', 1],
    ['the current version', 3],
  ])(
    'answers equal entries with the stored layout and writes nothing, whatever the base version: %s (#1830)',
    async (_, base) => {
      const layout = new FakeLayout(at(A, 3));

      await expect(replaceLayout(layout, A, base)).resolves.toMatchObject({
        layout: { entries: A, version: 3 },
        written: false,
      });
      expect(layout.calls).toEqual([]);
    },
  );

  it('replaces the layout at the version the client read, moving it on to a new version (#1830)', async () => {
    const layout = new FakeLayout(at(A, 3));

    await expect(replaceLayout(layout, B, 3)).resolves.toMatchObject({
      before: { entries: A, version: 3 },
      layout: { entries: B, version: 4 },
      written: true,
    });
    expect(layout.calls).toEqual(['updateIf(3)']);
  });

  it('refuses a write made from a stale version, with the current layout (#1830)', async () => {
    const layout = new FakeLayout(at(B, 4));

    const body = await conflictOf(replaceLayout(layout, A, 3));

    expect(body['current']).toMatchObject({ entries: B, version: 4 });
    expect(layout.calls).toEqual([]);
  });

  it('refuses a stale write against a layout removed on another device, with current null (#1830)', async () => {
    const layout = new FakeLayout();

    const body = await conflictOf(replaceLayout(layout, A, 3));

    expect(body['current']).toBeNull();
    expect(layout.calls).toEqual([]);
  });

  it('settles two first writes racing: the loser with equal entries gets the winner (#1830)', async () => {
    const layout = new FakeLayout();
    layout.interleave = () => {
      layout.row = at(A, 1);
    };

    await expect(replaceLayout(layout, A, null)).resolves.toMatchObject({
      layout: { entries: A, version: 1 },
      written: false,
    });
  });

  it('settles two first writes racing: the loser with other entries gets a 409, never a 500 (#1830)', async () => {
    const layout = new FakeLayout();
    layout.interleave = () => {
      layout.row = at(B, 1);
    };

    const body = await conflictOf(replaceLayout(layout, A, null));

    expect(body['current']).toMatchObject({ entries: B, version: 1 });
  });

  it('settles a replace that loses its race after the read (#1830)', async () => {
    const layout = new FakeLayout(at(A, 3));
    layout.interleave = () => {
      layout.row = at(B, 4);
    };

    const body = await conflictOf(replaceLayout(layout, [{ hidden: false, id: 'core.other' }], 3));

    expect(body['current']).toMatchObject({ entries: B, version: 4 });
  });

  it('answers a replace whose race was lost to the same entries with that layout (#1830)', async () => {
    const layout = new FakeLayout(at(A, 3));
    layout.interleave = () => {
      layout.row = at(B, 4);
    };

    await expect(replaceLayout(layout, B, 3)).resolves.toMatchObject({
      layout: { entries: B, version: 4 },
      written: false,
    });
  });

  it("answers a replace with the layout it wrote, not another device's later write (#1830)", async () => {
    const layout = new FakeLayout(at(A, 1));
    layout.afterWrite = () => {
      layout.row = at([{ hidden: false, id: 'core.other' }], 3);
    };

    await expect(replaceLayout(layout, B, 1)).resolves.toMatchObject({
      before: { entries: A, version: 1 },
      layout: { entries: B, version: 2 },
      written: true,
    });
  });

  it('lets an error that is not a unique violation through (#1830)', async () => {
    const layout = new FakeLayout();
    layout.create = async () => {
      throw new Error('connection lost');
    };

    await expect(replaceLayout(layout, A, null)).rejects.toThrow('connection lost');
  });
});

describe('removeLayout', () => {
  it('removes the layout at the version the client read (#1830)', async () => {
    const layout = new FakeLayout(at(A, 2));

    await expect(removeLayout(layout, 2)).resolves.toEqual({ removed: at(A, 2) });
    expect(layout.row).toBeNull();
  });

  it('refuses a removal made from a stale version, with the current layout (#1830)', async () => {
    const layout = new FakeLayout(at(B, 3));

    const body = await conflictOf(removeLayout(layout, 2));

    expect(body['current']).toMatchObject({ entries: B, version: 3 });
    expect(layout.row).not.toBeNull();
  });

  it('answers a removal with nothing stored as done, removing nothing (#1830)', async () => {
    const layout = new FakeLayout();

    await expect(removeLayout(layout, 2)).resolves.toEqual({ removed: null });
    expect(layout.calls).toEqual([]);
  });

  it('answers a removal that lost its race to another removal as done (#1830)', async () => {
    const layout = new FakeLayout(at(A, 2));
    layout.interleave = () => {
      layout.row = null;
    };

    await expect(removeLayout(layout, 2)).resolves.toEqual({ removed: null });
  });

  it('refuses a removal that lost its race to a replace (#1830)', async () => {
    const layout = new FakeLayout(at(A, 2));
    layout.interleave = () => {
      layout.row = at(B, 3);
    };

    const body = await conflictOf(removeLayout(layout, 2));

    expect(body['current']).toMatchObject({ entries: B, version: 3 });
  });
});

describe('a layout removed and saved again', () => {
  // A device that read the layout before it was removed still holds that
  // version. The new layout never takes it again, so the device's queued
  // write is refused rather than landing on a layout it never saw (#1830).
  it('refuses a write or a removal made from a version read before the removal (#1830)', async () => {
    const layout = new FakeLayout(at(A, 2));
    await removeLayout(layout, 2);
    const { layout: recreated } = await replaceLayout(layout, B, null);

    expect(recreated.version).toBeGreaterThan(2);
    const write = await conflictOf(replaceLayout(layout, A, 2));
    expect(write['current']).toMatchObject({ entries: B, version: recreated.version });
    await conflictOf(removeLayout(layout, 2));
    expect(layout.row).toMatchObject({ entries: B });
  });
});
