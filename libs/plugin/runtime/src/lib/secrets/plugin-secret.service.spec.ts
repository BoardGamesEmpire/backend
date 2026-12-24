import type { PluginUnitCoordinates, Prisma } from '@bge/database';
import { PluginGrantScope, Prisma as PrismaRuntime } from '@bge/database';
import { EncryptionService } from '@bge/services';
import type { PluginSecretDeclaration } from '@boardgamesempire/plugin-manifest';
import { PLUGIN_SECRET_MAX_LENGTH } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { SETTINGS_ISSUES_MAX } from '../config/settings-issue-limit';
import { changedSecretNames, PluginSecretService, secretTimestampsOf } from './plugin-secret.service';

/** One `plugin_secrets` row as the fake table holds it. */
interface SecretRow {
  ciphertext: string;
  householdId: string | null;
  name: string;
  pluginId: string;
  scopeId: string;
  scopeType: PluginGrantScope;
  updatedAt: Date;
  userId: string | null;
}

/** The filters the service sends: one plugin or several, one unit, and a name or a list of names. */
interface SecretWhere {
  readonly name?: string | { readonly in: readonly string[] };
  readonly pluginId?: string | { readonly in: readonly string[] };
  readonly scopeId?: string;
  readonly scopeType?: PluginGrantScope;
}

type SecretKey = Pick<SecretRow, 'name' | 'pluginId' | 'scopeId' | 'scopeType'>;

const matchesOne = (value: string, filter: string | { readonly in: readonly string[] } | undefined): boolean =>
  filter === undefined || (typeof filter === 'string' ? value === filter : filter.in.includes(value));

const matches = (row: SecretRow, where: SecretWhere): boolean =>
  matchesOne(row.pluginId, where.pluginId) &&
  (where.scopeType === undefined || row.scopeType === where.scopeType) &&
  (where.scopeId === undefined || row.scopeId === where.scopeId) &&
  matchesOne(row.name, where.name);

const sameKey = (row: SecretRow, key: SecretKey): boolean =>
  row.pluginId === key.pluginId &&
  row.scopeType === key.scopeType &&
  row.scopeId === key.scopeId &&
  row.name === key.name;

/**
 * An in-memory `pluginSecret` delegate that answers the calls the service
 * makes, honouring `select`, so a test can read back what was stored and see
 * which columns a read asked for. `updatedAt` stamps from `now`, as Prisma's
 * `@updatedAt` stamps from the app's clock.
 */
function fakeSecretTable(now: () => Date) {
  const rows: SecretRow[] = [];

  const project = (row: SecretRow, select?: Readonly<Record<string, boolean>>): Partial<SecretRow> =>
    select === undefined
      ? { ...row }
      : Object.fromEntries(Object.entries(row).filter(([column]) => select[column] === true));

  const delegate = {
    deleteMany: jest.fn(async ({ where }: { where: SecretWhere }) => {
      const doomed = rows.filter((row) => matches(row, where));
      doomed.forEach((row) => rows.splice(rows.indexOf(row), 1));

      return { count: doomed.length };
    }),
    findMany: jest.fn(async ({ select, where }: { select?: Readonly<Record<string, boolean>>; where: SecretWhere }) =>
      rows.filter((row) => matches(row, where)).map((row) => project(row, select)),
    ),
    upsert: jest.fn(
      async (args: {
        create: Omit<SecretRow, 'updatedAt'>;
        select: Readonly<Record<string, boolean>>;
        update: Pick<SecretRow, 'ciphertext'>;
        where: { pluginId_scopeType_scopeId_name: SecretKey };
      }) => {
        // Prisma's own refusal of a malformed argument prints every argument,
        // the ciphertext among them, as this one does.
        if (typeof args.create.pluginId !== 'string') {
          throw new PrismaRuntime.PrismaClientValidationError(`Invalid upsert() invocation: ${JSON.stringify(args)}`, {
            clientVersion: 'test',
          });
        }

        // The shape Prisma runs as one native INSERT … ON CONFLICT: the where
        // is the create's key and the select is scalar (#581).
        expect(args.select).toEqual({ name: true });
        expect(args.where.pluginId_scopeType_scopeId_name).toEqual({
          pluginId: args.create.pluginId,
          scopeType: args.create.scopeType,
          scopeId: args.create.scopeId,
          name: args.create.name,
        });

        const existing = rows.find((row) => sameKey(row, args.where.pluginId_scopeType_scopeId_name));
        if (existing) {
          Object.assign(existing, args.update, { updatedAt: now() });

          return { ...existing };
        }

        const created = { ...args.create, updatedAt: now() };
        rows.push(created);

        return { ...created };
      },
    ),
  };

  return { delegate, rows };
}

/** An EncryptionService under its own key, as the api and coordinator build it from `system.encryption_key`. */
const encryptionUnder = (key: string): EncryptionService =>
  new EncryptionService({ get: () => key } as unknown as ConstructorParameters<typeof EncryptionService>[0]);

const declaration = (name: string, required = false): PluginSecretDeclaration => ({
  name,
  label: name,
  required,
});

const SERVER: PluginUnitCoordinates = { scopeType: 'Server' };
const HOUSEHOLD: PluginUnitCoordinates = { scopeType: 'Household', householdId: 'household-1' };
const USER: PluginUnitCoordinates = { scopeType: 'User', userId: 'user-1' };

describe('PluginSecretService (#581)', () => {
  const declared = [declaration('apiKey', true), declaration('webhookUrl')];
  let clock: Date;
  let table: ReturnType<typeof fakeSecretTable>;
  let db: Prisma.TransactionClient;
  let encryption: EncryptionService;
  let service: PluginSecretService;
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    clock = new Date('2026-12-05T10:00:00.000Z');
    table = fakeSecretTable(() => clock);
    db = { pluginSecret: table.delegate } as unknown as Prisma.TransactionClient;
    encryption = encryptionUnder('the-servers-own-key');
    service = new PluginSecretService(encryption);
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorLog.mockRestore();
  });

  // The one secret change every settings writer runs inside its transaction
  // (#581): the server and household PATCHes and the household switch-on.
  describe('applyChanges', () => {
    it('answers the names it changed, the times before and after, and the status after (#581)', async () => {
      await service.write(db, { pluginId: 'plugin-1', unit: HOUSEHOLD, changes: { webhookUrl: 'old' } });
      clock = new Date('2026-12-05T11:00:00.000Z');

      const result = await service.applyChanges(db, {
        declared,
        pluginId: 'plugin-1',
        unit: HOUSEHOLD,
        changes: { apiKey: 'k-1', webhookUrl: null },
      });

      expect(result.changedNames).toEqual(['apiKey', 'webhookUrl']);
      expect(result.before).toEqual({ webhookUrl: '2026-12-05T10:00:00.000Z' });
      expect(result.after).toEqual({ apiKey: '2026-12-05T11:00:00.000Z' });
      expect(result.status).toEqual([
        { name: 'apiKey', set: true, updatedAt: new Date('2026-12-05T11:00:00.000Z') },
        { name: 'webhookUrl', set: false, updatedAt: null },
      ]);
    });

    it('writes nothing for no changes, and answers one read as both before and after (#581)', async () => {
      await service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: 'a' } });
      table.delegate.findMany.mockClear();

      const result = await service.applyChanges(db, { declared, pluginId: 'plugin-1', unit: SERVER, changes: null });

      expect(result.changedNames).toEqual([]);
      expect(result.before).toEqual({ apiKey: '2026-12-05T10:00:00.000Z' });
      expect(result.after).toEqual(result.before);
      expect(table.delegate.findMany).toHaveBeenCalledTimes(1);
      expect(table.delegate.upsert).toHaveBeenCalledTimes(1);
      expect(table.delegate.deleteMany).not.toHaveBeenCalled();
    });

    it('takes the times before from a caller that already read them, and reads only the status (#581)', async () => {
      const before = { webhookUrl: '2026-12-01T00:00:00.000Z' };

      const result = await service.applyChanges(db, {
        declared,
        pluginId: 'plugin-1',
        unit: HOUSEHOLD,
        changes: { apiKey: 'k-1' },
        before,
      });

      expect(result.before).toBe(before);
      expect(table.delegate.findMany).toHaveBeenCalledTimes(1);
    });

    it("answers a caller's times before for no changes too, and reads only the status (#581)", async () => {
      const before = { webhookUrl: '2026-12-01T00:00:00.000Z' };

      const result = await service.applyChanges(db, {
        declared,
        pluginId: 'plugin-1',
        unit: HOUSEHOLD,
        changes: null,
        before,
      });

      expect(result.before).toBe(before);
      expect(result.changedNames).toEqual([]);
      expect(table.delegate.findMany).toHaveBeenCalledTimes(1);
    });

    it('answers no changed name for a clear of a secret that is not set (#581)', async () => {
      const result = await service.applyChanges(db, {
        declared,
        pluginId: 'plugin-1',
        unit: SERVER,
        changes: { apiKey: null },
      });

      expect(result.changedNames).toEqual([]);
      expect(result.before).toEqual(result.after);
    });
  });

  describe('write', () => {
    it('stores ciphertext, never the value (#581)', async () => {
      const value = 'sk-live-0123456789';

      await expect(
        service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: value } }),
      ).resolves.toEqual(['apiKey']);

      expect(table.rows).toHaveLength(1);
      const [row] = table.rows;
      expect(row.ciphertext).not.toBe(value);
      expect(row.ciphertext).not.toContain(value);
      expect(encryption.decrypt(row.ciphertext)).toBe(value);
      expect(row).toMatchObject({
        pluginId: 'plugin-1',
        scopeType: PluginGrantScope.Server,
        scopeId: '',
        householdId: null,
        userId: null,
        name: 'apiKey',
      });
    });

    // The CHECKs on `plugin_secrets` refuse a row whose foreign key disagrees
    // with its scope id, so a household or user row carries its own key.
    it.each([
      [
        'a household',
        HOUSEHOLD,
        { scopeType: PluginGrantScope.Household, scopeId: 'household-1', householdId: 'household-1', userId: null },
      ],
      ['a user', USER, { scopeType: PluginGrantScope.User, scopeId: 'user-1', householdId: null, userId: 'user-1' }],
    ])("keys %s unit's secret to its own row (#581)", async (_unit, unit, columns) => {
      await service.write(db, { pluginId: 'plugin-1', unit, changes: { apiKey: 'value' } });

      expect(table.rows).toEqual([expect.objectContaining(columns)]);
    });

    it('null clears a secret, and a name left out is unchanged (#581)', async () => {
      await service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: 'one', webhookUrl: 'two' } });
      const kept = { ...table.rows.find((row) => row.name === 'webhookUrl') };

      await expect(
        service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: null } }),
      ).resolves.toEqual(['apiKey']);

      expect(table.rows).toEqual([kept]);
    });

    it('counts a clear of an unset secret as no change (#581)', async () => {
      await expect(
        service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: null } }),
      ).resolves.toEqual([]);
    });

    // A sent value always writes: values are never decrypted to compare (#581).
    it('counts a value sent again as a change, and moves its time (#581)', async () => {
      await service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: 'same' } });
      clock = new Date('2026-12-05T11:00:00.000Z');

      await expect(
        service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: 'same' } }),
      ).resolves.toEqual(['apiKey']);

      expect(table.rows[0].updatedAt).toEqual(clock);
    });

    it('touches only the unit it is given (#581)', async () => {
      await service.write(db, { pluginId: 'plugin-1', unit: HOUSEHOLD, changes: { apiKey: 'household value' } });

      await expect(
        service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: null } }),
      ).resolves.toEqual([]);

      expect(table.rows).toHaveLength(1);
    });

    it('refuses a malformed write with an error that carries neither the value nor its ciphertext (#581)', async () => {
      const value = 'sk-live-0123456789';
      const encrypt = jest.spyOn(encryption, 'encrypt');

      const failure = await service
        .write(db, { pluginId: undefined as unknown as string, unit: SERVER, changes: { apiKey: value } })
        .then(
          () => null,
          (error: unknown) => error,
        );

      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(PrismaRuntime.PrismaClientValidationError);
      const ciphertext = encrypt.mock.results[0]?.value as string;
      const text = `${String(failure)} ${(failure as Error).stack ?? ''} ${String((failure as Error).cause)}`;
      expect(text).toContain('apiKey');
      expect(text).not.toContain(value);
      expect(text).not.toContain(ciphertext);
      expect((failure as Error).cause).toBeUndefined();
    });

    it('lets any other failure of the write through as it was, for the transaction to roll back (#581)', async () => {
      const failure = new Error('connection reset');
      table.delegate.upsert.mockRejectedValueOnce(failure);

      await expect(
        service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: 'sk-live-0123456789' } }),
      ).rejects.toBe(failure);
    });

    // `validateChanges` refuses these first, so this is a caller bug; the
    // value must not reach `encrypt`, whose own TypeError prints it.
    it('refuses a value that is not a string before encrypting it (#581)', async () => {
      const encrypt = jest.spyOn(encryption, 'encrypt');
      const value = { token: 'sk-live-0123456789' };

      await expect(
        service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: value as unknown as string } }),
      ).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('sk-live') }));

      expect(encrypt).not.toHaveBeenCalled();
      expect(table.rows).toEqual([]);
    });
  });

  describe('validateChanges', () => {
    const tooLong = 'x'.repeat(PLUGIN_SECRET_MAX_LENGTH + 1);

    // The last column is the sent value as text, which no issue may repeat.
    it.each([
      ['an undeclared name', { password: 'hunter2' }, 'password', 'secret-undeclared', {}, 'hunter2'],
      ['an undeclared name, even to clear it', { password: null }, 'password', 'secret-undeclared', {}, 'null'],
      ['a number', { apiKey: 51_234 }, 'apiKey', 'secret-not-string', {}, '51234'],
      ['an object', { apiKey: { value: 'hunter2' } }, 'apiKey', 'secret-not-string', {}, 'hunter2'],
      ['an empty string', { apiKey: '' }, 'apiKey', 'secret-empty', {}, null],
      ['a clear of a required secret', { apiKey: null }, 'apiKey', 'secret-required-clear', {}, null],
      [
        `a value over ${PLUGIN_SECRET_MAX_LENGTH} characters`,
        { apiKey: tooLong },
        'apiKey',
        'secret-too-long',
        { maxLength: PLUGIN_SECRET_MAX_LENGTH },
        tooLong,
      ],
    ])('refuses %s (#581)', (_case, changes, name, keyword, params, valueText) => {
      const issues = service.validateChanges('discord-notify', declared, changes);

      expect(issues).toEqual([
        {
          path: `secrets.${name}`,
          keyword,
          message: expect.stringContaining(name),
          params: { name, ...params },
        },
      ]);
      if (valueText !== null) {
        expect(JSON.stringify(issues)).not.toContain(valueText);
      }
    });

    // An undeclared name is whatever key the client sent, at any length.
    it('cuts an overlong undeclared name in the path and the message (#581)', () => {
      const name = 'a'.repeat(5_000);

      const [issue] = service.validateChanges('discord-notify', declared, { [name]: 'x' });

      expect(issue.path).toBe(`secrets.${'a'.repeat(64)}…`);
      expect(issue.message).toContain(`${'a'.repeat(64)}…`);
      expect(issue.message).not.toContain('a'.repeat(65));
    });

    it('names the secret in its message, never the value (#581)', () => {
      const [issue] = service.validateChanges('discord-notify', declared, { password: 'hunter2' });

      expect(issue.message).not.toContain('hunter2');
    });

    it('accepts a clear and a value of the longest length (#581)', () => {
      expect(
        service.validateChanges('discord-notify', declared, {
          apiKey: 'x'.repeat(PLUGIN_SECRET_MAX_LENGTH),
          webhookUrl: null,
        }),
      ).toEqual([]);
    });

    it('collects every issue (#581)', () => {
      expect(
        service.validateChanges('discord-notify', declared, { apiKey: '', webhookUrl: 5, other: 'x' }),
      ).toHaveLength(3);
    });

    // An undeclared name is a few bytes to send, and its issue is hundreds.
    it('stops at the limit, and says there are more (#1173)', () => {
      const names = Array.from({ length: SETTINGS_ISSUES_MAX + 1 }, (_, index) => [`s${index}`, 'x']);

      const issues = service.validateChanges('discord-notify', declared, Object.fromEntries(names));

      expect(issues).toHaveLength(SETTINGS_ISSUES_MAX + 1);
      expect(issues.at(-1)).toMatchObject({ keyword: 'more-issues', path: '' });
    });
  });

  describe('status', () => {
    it('status lists declared names only, in declaration order (#581)', async () => {
      await service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { webhookUrl: 'w', withheld: 'old' } });

      await expect(
        service.status(db, {
          pluginId: 'plugin-1',
          unit: SERVER,
          declared: [declaration('apiKey'), declaration('webhookUrl')],
        }),
      ).resolves.toEqual([
        { name: 'apiKey', set: false, updatedAt: null },
        { name: 'webhookUrl', set: true, updatedAt: clock },
      ]);
    });

    it('never reads the ciphertext (#581)', async () => {
      await service.status(db, { pluginId: 'plugin-1', unit: SERVER, declared });

      expect(table.delegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.not.objectContaining({ ciphertext: true }) }),
      );
    });

    it('asks nothing of the database when nothing is declared (#581)', async () => {
      await expect(service.status(db, { pluginId: 'plugin-1', unit: SERVER, declared: [] })).resolves.toEqual([]);

      expect(table.delegate.findMany).not.toHaveBeenCalled();
    });
  });

  describe('timestamps', () => {
    it('maps each set declared secret to its ISO time, and nothing else (#581)', async () => {
      await service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: 'a', withheld: 'old' } });

      await expect(service.timestamps(db, { pluginId: 'plugin-1', unit: SERVER, declared })).resolves.toEqual({
        apiKey: '2026-12-05T10:00:00.000Z',
      });
    });

    it('lists the times in declaration order, not the order rows come back in (#581)', async () => {
      await service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: 'a', webhookUrl: 'w' } });
      const reversed = [declaration('webhookUrl'), declaration('apiKey')];

      const stamps = await service.timestamps(db, { pluginId: 'plugin-1', unit: SERVER, declared: reversed });

      expect(Object.keys(stamps)).toEqual(['webhookUrl', 'apiKey']);
    });
  });

  describe('reveal', () => {
    it('decrypts each set declared secret, and leaves a withheld one out (#581)', async () => {
      await service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: 'a-value', withheld: 'old' } });

      await expect(service.reveal(db, { pluginId: 'plugin-1', unit: SERVER, declared })).resolves.toEqual({
        values: { apiKey: 'a-value' },
        undecryptable: [],
      });
    });

    // The callers reveal on every reload and every plugin call, so they log
    // once per secret and time; a log here would repeat on each (#581).
    it('leaves out a secret that no longer decrypts and names it with its time, logging nothing of its own (#581)', async () => {
      // Written under the key the server had before, which it no longer holds.
      const earlierKey = new PluginSecretService(encryptionUnder('the-servers-earlier-key'));
      await earlierKey.write(db, {
        pluginId: 'plugin-1',
        unit: SERVER,
        changes: { webhookUrl: 'https://hooks/secret' },
      });
      const writtenAt = clock;
      clock = new Date('2026-12-05T11:00:00.000Z');
      await service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: 'a-value' } });
      const ciphertext = table.rows.find((row) => row.name === 'webhookUrl')?.ciphertext ?? '';

      const revealed = await service.reveal(db, { pluginId: 'plugin-1', unit: SERVER, declared });

      expect(revealed).toEqual({
        values: { apiKey: 'a-value' },
        undecryptable: [{ name: 'webhookUrl', updatedAt: writtenAt }],
      });
      expect(Object.isFrozen(revealed.values)).toBe(true);
      expect(JSON.stringify(revealed)).not.toContain(ciphertext);
      // Nothing is logged here, EncryptionService's own line included.
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('asks nothing of the database when nothing is declared (#581)', async () => {
      await expect(service.reveal(db, { pluginId: 'plugin-1', unit: SERVER, declared: [] })).resolves.toEqual({
        values: {},
        undecryptable: [],
      });

      expect(table.delegate.findMany).not.toHaveBeenCalled();
    });
  });

  describe('deleteAllFor', () => {
    it("deletes every unit's secrets of the plugin and no other plugin's (#581)", async () => {
      await service.write(db, { pluginId: 'plugin-1', unit: SERVER, changes: { apiKey: 'a' } });
      await service.write(db, { pluginId: 'plugin-1', unit: HOUSEHOLD, changes: { apiKey: 'b' } });
      await service.write(db, { pluginId: 'plugin-2', unit: SERVER, changes: { apiKey: 'c' } });

      await service.deleteAllFor(db, 'plugin-1');

      expect(table.rows.map((row) => row.pluginId)).toEqual(['plugin-2']);
    });
  });
});

describe('secretTimestampsOf (#581)', () => {
  it("names each set secret with its ISO time and leaves an unset one out, so a write's status and its event agree from one read", () => {
    expect(
      secretTimestampsOf([
        { name: 'apiKey', set: true, updatedAt: new Date('2026-12-05T10:00:00.000Z') },
        { name: 'webhookUrl', set: false, updatedAt: null },
      ]),
    ).toEqual({ apiKey: '2026-12-05T10:00:00.000Z' });
  });
});

describe('changedSecretNames (#581)', () => {
  it('counts every sent value, set or not, and a clear only of a secret that is set, in write order', () => {
    expect(
      changedSecretNames(
        { webhookUrl: 'https://hook.test', apiKey: 'k-again', token: null, stale: null },
        { apiKey: '2026-12-05T10:00:00.000Z', token: '2026-12-05T10:00:00.000Z' },
      ),
    ).toEqual(['apiKey', 'token', 'webhookUrl']);
  });

  it('answers none for clears of secrets that are not set', () => {
    expect(changedSecretNames({ apiKey: null }, {})).toEqual([]);
  });
});
