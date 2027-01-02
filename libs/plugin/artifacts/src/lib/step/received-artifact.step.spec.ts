import type { PluginArtifact } from '@bge/database';
import type { PluginDirectoryResolverService, PluginGrantAuthorityService } from '@bge/plugin';
import { PluginDirectoryNotFoundError } from '@bge/plugin';
import type { PluginArtifactDirectory } from '@boardgamesempire/plugin-contract';
import { buildPluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { Logger } from '@nestjs/common';
import { join } from 'node:path';
import { PluginAdvisoryConfirmationError, PluginArtifactNotFoundError } from '../artifacts.errors';
import type { PluginArtifactStore } from '../store/plugin-artifact.store';
import type { ReceivedArtifactPlan } from './received-artifact.step';
import { ReceivedArtifactStep } from './received-artifact.step';

describe('ReceivedArtifactStep (#1367)', () => {
  const sha256 = buildPluginArtifactSha256('a');
  const rootDir = join('/plugins', 'acme.demo-sink', sha256);
  const directory: PluginArtifactDirectory = {
    slug: 'acme.demo-sink',
    sha256,
    rootDir,
    manifestPath: join(rootDir, 'manifest.json'),
    packageJsonPath: join(rootDir, 'package.json'),
  };
  const refreshedExpiry = new Date('2026-12-28T10:00:00.000Z');
  const checkedRow = (packageName: string | null): PluginArtifact =>
    ({
      sha256,
      slug: 'acme.demo-sink',
      expiresAt: refreshedExpiry,
      advisoryOutcome: packageName === null ? 'NoLockfile' : 'Checked',
      advisoryCheckedAt: new Date('2026-12-21T10:00:00.000Z'),
      advisoryCompletedAt: new Date('2026-12-21T10:00:00.000Z'),
      advisoryFailure: null,
      advisoryUpstreamStatus: null,
      advisoryFindings:
        packageName === null
          ? null
          : [
              {
                advisoryUrl: 'https://github.com/advisories/GHSA-xxxx',
                packageName,
                severity: 'high',
                title: 'A problem',
                version: '1.0.0',
              },
            ],
    }) as unknown as PluginArtifact;
  const artifact = checkedRow(null);

  class NotServerAdmin extends Error {}

  let order: string[];
  let store: { refreshForInstall: jest.Mock; remove: jest.Mock };
  let directories: { resolve: jest.Mock };
  let authority: { isServerAdmin: jest.Mock };
  let warn: jest.SpyInstance;
  let step: ReceivedArtifactStep;

  /** A mock that records its name in `order` before it answers. */
  const recorded = <T>(name: string, answer: () => T): jest.Mock =>
    jest.fn(() => {
      order.push(name);
      return answer();
    });

  const planOf = (overrides: Partial<ReceivedArtifactPlan<string>> = {}): ReceivedArtifactPlan<string> => ({
    actorId: 'admin-1',
    requestedSha256: sha256,
    advisoryConfirmation: {},
    alreadyDone: recorded('alreadyDone', () => Promise.resolve(null)),
    assertFits: recorded('assertFits', () => undefined),
    handOff: recorded('handOff', () => Promise.resolve('handed off')),
    notServerAdmin: () => new NotServerAdmin(),
    situation: (result) => `It was ${result}`,
    winner: recorded('winner', () => Promise.resolve(null)),
    ...overrides,
  });

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    order = [];
    store = {
      refreshForInstall: recorded('refresh', () => Promise.resolve(artifact)),
      remove: recorded('remove', () => Promise.resolve()),
    };
    directories = { resolve: recorded('resolve', () => Promise.resolve(directory)) };
    authority = { isServerAdmin: recorded('authority', () => Promise.resolve(true)) };

    step = new ReceivedArtifactStep(
      store as unknown as PluginArtifactStore,
      directories as unknown as PluginDirectoryResolverService,
      authority as unknown as PluginGrantAuthorityService,
      new Logger('ReceivedArtifactStepSpec'),
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs its steps in order (#1367)', async () => {
    const plan = planOf();

    await expect(step.run(plan)).resolves.toBe('handed off');

    expect(order).toEqual(['authority', 'alreadyDone', 'refresh', 'assertFits', 'resolve', 'handOff', 'remove']);
    expect(plan.handOff).toHaveBeenCalledWith(artifact, directory, {
      acknowledgedPackages: [],
      checkedAt: '2026-12-21T10:00:00.000Z',
      failure: null,
      findings: null,
      outcome: 'NoLockfile',
      skipConfirmed: false,
      upstreamStatus: null,
    });
    expect(store.remove).toHaveBeenCalledWith(sha256);
  });

  it('refuses before anything else when the caller is not the server admin (#1367)', async () => {
    authority.isServerAdmin.mockResolvedValue(false);
    const plan = planOf({ requestedSha256: 'not a checksum' });

    await expect(step.run(plan)).rejects.toBeInstanceOf(NotServerAdmin);

    expect(plan.alreadyDone).not.toHaveBeenCalled();
    expect(store.refreshForInstall).not.toHaveBeenCalled();
  });

  it('a value that is no checksum is not found (#1367)', async () => {
    const plan = planOf({ requestedSha256: 'not a checksum' });

    await expect(step.run(plan)).rejects.toBeInstanceOf(PluginArtifactNotFoundError);

    expect(plan.alreadyDone).not.toHaveBeenCalled();
  });

  it('answers work already done without touching the row (#1367)', async () => {
    const plan = planOf({ alreadyDone: () => Promise.resolve('done before') });

    await expect(step.run(plan)).resolves.toBe('done before');

    expect(order).toEqual(['authority']);
  });

  it('looks for a winner when the row is gone, and after a refused hand-off (#1367)', async () => {
    const winner = jest.fn().mockResolvedValue('the winner');

    store.refreshForInstall.mockResolvedValueOnce(null);
    await expect(step.run(planOf({ winner }))).resolves.toBe('the winner');

    const handOff = jest.fn().mockRejectedValue(new Error('conflict'));
    await expect(step.run(planOf({ winner, handOff }))).resolves.toBe('the winner');

    expect(winner).toHaveBeenCalledTimes(2);
    expect(winner).toHaveBeenCalledWith(sha256);
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('a row that is gone with no winner is not found, and a failed look there propagates (#1367)', async () => {
    store.refreshForInstall.mockResolvedValue(null);
    await expect(step.run(planOf())).rejects.toBeInstanceOf(PluginArtifactNotFoundError);

    const lost = new Error('connection lost');
    await expect(step.run(planOf({ winner: () => Promise.reject(lost) }))).rejects.toBe(lost);
  });

  it('a failed look for a winner keeps the refusal, and logs the warning the caller describes (#1367)', async () => {
    const refusal = new Error('refused');
    const failing: Partial<ReceivedArtifactPlan<string>> = {
      handOff: () => Promise.reject(refusal),
      winner: () => Promise.reject(new Error('connection lost')),
    };

    await expect(step.run(planOf(failing))).rejects.toBe(refusal);
    expect(warn).not.toHaveBeenCalled();

    const describeFailedLook = (err: unknown) => `The look failed: ${(err as Error).message}`;
    await expect(step.run(planOf({ ...failing, describeFailedLook }))).rejects.toBe(refusal);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('The look failed: connection lost');
  });

  it('an artifact refused as not fitting keeps its row (#1367)', async () => {
    const refusal = new Error('another plugin');
    const plan = planOf({
      assertFits: () => {
        throw refusal;
      },
    });

    await expect(step.run(plan)).rejects.toBe(refusal);

    expect(directories.resolve).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  // A re-post places the directory again and moves the row's expiry, so the
  // delete that names the expiry this step read leaves that row (#1180).
  it('a row whose directory is gone is removed, as this step read it, and not found (#1367, #1180)', async () => {
    directories.resolve.mockRejectedValue(new PluginDirectoryNotFoundError('acme.demo-sink', rootDir));
    const plan = planOf();

    await expect(step.run(plan)).rejects.toBeInstanceOf(PluginArtifactNotFoundError);

    expect(store.remove).toHaveBeenCalledWith(sha256, refreshedExpiry);
    expect(plan.handOff).not.toHaveBeenCalled();
  });

  it('refuses an advisory check that is not confirmed: the row stays and nothing is handed off (#1095)', async () => {
    store.refreshForInstall.mockResolvedValue(checkedRow('left-pad'));
    const plan = planOf();

    await expect(step.run(plan)).rejects.toMatchObject({
      name: 'PluginAdvisoryConfirmationError',
      slug: 'acme.demo-sink',
      problem: 'packages',
      expectedPackages: ['left-pad'],
    });

    expect(plan.handOff).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('hands off with what was confirmed (#1095)', async () => {
    store.refreshForInstall.mockResolvedValue(checkedRow('left-pad'));
    const plan = planOf({ advisoryConfirmation: { acknowledgeAdvisoryPackages: ['left-pad'] } });

    await step.run(plan);

    expect(plan.handOff).toHaveBeenCalledWith(
      expect.anything(),
      directory,
      expect.objectContaining({ acknowledgedPackages: ['left-pad'], outcome: 'Checked' }),
    );
  });

  // Another server admin ran the check again after this one read the artifact.
  it('a result replaced since the read is refused with the new names (#1095)', async () => {
    store.refreshForInstall.mockResolvedValue(checkedRow('minimist'));
    const plan = planOf({ advisoryConfirmation: { acknowledgeAdvisoryPackages: ['left-pad'] } });

    const refused = await step.run(plan).catch((err: unknown) => err);

    expect(refused).toBeInstanceOf(PluginAdvisoryConfirmationError);
    expect(refused).toMatchObject({ expectedPackages: ['minimist'], receivedPackages: ['left-pad'] });
    expect(plan.handOff).not.toHaveBeenCalled();
  });

  // Another request installed the artifact after this one looked, and a check
  // run again in between changed what had to be confirmed.
  it('an advisory refusal answers with the winner, when a concurrent call finished first (#1095)', async () => {
    store.refreshForInstall.mockResolvedValue(checkedRow('left-pad'));
    const plan = planOf({ winner: jest.fn().mockResolvedValue('the winner') });

    await expect(step.run(plan)).resolves.toBe('the winner');

    expect(plan.winner).toHaveBeenCalledWith(sha256);
    expect(plan.handOff).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('an advisory refusal with no winner is the answer, and the row stays (#1095)', async () => {
    store.refreshForInstall.mockResolvedValue(checkedRow('left-pad'));
    const plan = planOf();

    await expect(step.run(plan)).rejects.toBeInstanceOf(PluginAdvisoryConfirmationError);

    // The row's read is mocked over here, so it records nothing.
    expect(order).toEqual(['authority', 'alreadyDone', 'assertFits', 'resolve', 'winner']);
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('a row that cannot be deleted is logged with the situation, and the result stands (#1367)', async () => {
    store.remove.mockRejectedValue(new Error('connection lost'));

    await expect(step.run(planOf())).resolves.toBe('handed off');

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('It was handed off'));
  });
});
