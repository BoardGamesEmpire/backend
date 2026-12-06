import type { PluginUnitCoordinates } from '@bge/database';
import { createUndecryptableSecretLog } from './undecryptable-secret-log';

const SERVER: PluginUnitCoordinates = { scopeType: 'Server' };
const HOUSEHOLD: PluginUnitCoordinates = { scopeType: 'Household', householdId: 'household-1' };

describe('createUndecryptableSecretLog (#581)', () => {
  const setAt = new Date('2026-12-05T10:00:00.000Z');
  let lines: string[];
  let log: ReturnType<typeof createUndecryptableSecretLog>;

  beforeEach(() => {
    lines = [];
    log = createUndecryptableSecretLog((line) => lines.push(line));
  });

  // Every reload and every interval reveals again, so a secret that stays
  // undecryptable would otherwise be logged on each (#581).
  it('logs a secret that no longer decrypts once per name and time, by plugin, unit and name (#581)', () => {
    log('discord-notify', SERVER, [{ name: 'webhookUrl', updatedAt: setAt }]);
    log('discord-notify', SERVER, [{ name: 'webhookUrl', updatedAt: setAt }]);

    expect(lines).toEqual([expect.stringMatching(/discord-notify.*webhookUrl.*the Server unit/)]);
  });

  it('logs it again once it is set again, since that is a new secret (#581)', () => {
    log('discord-notify', SERVER, [{ name: 'webhookUrl', updatedAt: setAt }]);
    log('discord-notify', SERVER, [{ name: 'webhookUrl', updatedAt: new Date('2026-12-06T10:00:00.000Z') }]);

    expect(lines).toHaveLength(2);
  });

  it('tells the same name apart by plugin and by unit (#581)', () => {
    log('discord-notify', SERVER, [{ name: 'apiKey', updatedAt: setAt }]);
    log('other-plugin', SERVER, [{ name: 'apiKey', updatedAt: setAt }]);
    log('discord-notify', HOUSEHOLD, [{ name: 'apiKey', updatedAt: setAt }]);

    expect(lines).toHaveLength(3);
  });

  // Each reveal names every secret of the unit that failed, so one left out
  // decrypts again or is no longer declared; it is forgotten, which keeps
  // what the log holds to the secrets failing now (#581).
  it('forgets a secret once a reveal of its unit no longer names it, so a later failure is logged anew (#581)', () => {
    log('discord-notify', SERVER, [{ name: 'webhookUrl', updatedAt: setAt }]);
    log('discord-notify', SERVER, []);
    log('discord-notify', SERVER, [{ name: 'webhookUrl', updatedAt: setAt }]);

    expect(lines).toHaveLength(2);
  });

  it("keeps another unit's entries when one unit's reveal names none (#581)", () => {
    log('discord-notify', SERVER, [{ name: 'apiKey', updatedAt: setAt }]);
    log('discord-notify', HOUSEHOLD, []);
    log('discord-notify', SERVER, [{ name: 'apiKey', updatedAt: setAt }]);

    expect(lines).toHaveLength(1);
  });

  // The log names the unit, so the operator can tell who must enter it again.
  it("names a household unit's id when its secret no longer decrypts (#581)", () => {
    log('discord-notify', HOUSEHOLD, [{ name: 'apiKey', updatedAt: setAt }]);

    expect(lines).toEqual([expect.stringMatching(/discord-notify.*apiKey.*Household unit 'household-1'/)]);
  });
});
