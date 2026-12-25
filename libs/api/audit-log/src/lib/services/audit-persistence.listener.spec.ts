import { AuditContextService, AuditExclude, Auditable, MutationEvent } from '@bge/actor-context';
import type { INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { UNATTRIBUTED_ACTOR } from '../constants/audit-log.constants';
import { AuditLogService } from './audit-log.service';
import { AuditPersistenceListener } from './audit-persistence.listener';
import { AuditUnattributedNotifierService } from './audit-unattributed-notifier.service';

interface SamplePayload {
  id: string;
  passwordHash: string;
  title: string;
}

abstract class SampleEvent extends MutationEvent<SamplePayload> {
  readonly subject = 'Sample';
  readonly subjectId: string;

  constructor(
    before: Readonly<Partial<SamplePayload>> | null,
    after: Readonly<Partial<SamplePayload>> | null,
    initiatedAt = new Date(),
  ) {
    super(before, after, initiatedAt);
    this.subjectId = (after ?? before)?.id ?? 'sample-unknown';
  }
}

// Undecorated on purpose: opt-out semantics must persist it.
class UndecoratedEvent extends SampleEvent {}

@Auditable(false)
class OptedOutEvent extends SampleEvent {}

@AuditExclude(['passwordHash'])
class RedactedEvent extends SampleEvent {}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Mounts a route that holds its request open until the test releases it, so a
 * test can close the app while a request is still in flight.
 */
const holdOneRequest = (app: INestApplication) => {
  let release!: () => void;
  let markArrived!: () => void;
  const arrived = new Promise<void>((resolve) => (markArrived = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));

  app.getHttpAdapter().get('/held', (_req: IncomingMessage, res: ServerResponse) => {
    markArrived();
    void released.then(() => res.end('done'));
  });

  return { arrived, release };
};

// No keep-alive agent, so the connection ends with the response.
const getBody = (port: number, path: string) =>
  new Promise<string>((resolve, reject) => {
    get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });

describe('AuditPersistenceListener', () => {
  let emitter: jest.Mocked<Pick<EventEmitter2, 'onAny' | 'offAny'>>;
  let auditContext: jest.Mocked<Pick<AuditContextService, 'getActor' | 'getSource' | 'getCorrelationId'>>;
  let auditLog: jest.Mocked<Pick<AuditLogService, 'record'>>;
  let notifier: jest.Mocked<Pick<AuditUnattributedNotifierService, 'notify'>>;
  let listener: AuditPersistenceListener;
  let anyListener: (event: string | string[], payload: unknown) => void;

  beforeEach(() => {
    emitter = { onAny: jest.fn(), offAny: jest.fn() };
    auditContext = {
      getActor: jest.fn().mockReturnValue({ kind: 'user', userId: 'u1' }),
      getSource: jest.fn().mockReturnValue('http'),
      getCorrelationId: jest.fn().mockReturnValue('corr-1'),
    };
    auditLog = { record: jest.fn().mockResolvedValue(undefined) };
    notifier = { notify: jest.fn().mockResolvedValue(undefined) };

    listener = new AuditPersistenceListener(
      emitter as unknown as EventEmitter2,
      new Reflector(),
      auditContext as unknown as AuditContextService,
      auditLog as unknown as AuditLogService,
      notifier as unknown as AuditUnattributedNotifierService,
    );

    listener.onModuleInit();
    anyListener = emitter.onAny.mock.calls[0][0] as typeof anyListener;
  });

  it('registers on init and unregisters the same handler on shutdown', () => {
    expect(emitter.onAny).toHaveBeenCalledTimes(1);

    listener.onApplicationShutdown();

    expect(emitter.offAny).toHaveBeenCalledWith(anyListener);
  });

  it('stays attached until an in-flight request has finished', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        AuditPersistenceListener,
        Reflector,
        { provide: EventEmitter2, useValue: emitter },
        { provide: AuditContextService, useValue: auditContext },
        { provide: AuditLogService, useValue: auditLog },
        { provide: AuditUnattributedNotifierService, useValue: notifier },
      ],
    }).compile();
    const app = moduleRef.createNestApplication({ logger: false });
    const { arrived, release } = holdOneRequest(app);
    await app.listen(0, '127.0.0.1');
    const server = app.getHttpServer() as Server;
    emitter.offAny.mockClear();

    const response = getBody((server.address() as AddressInfo).port, '/held');
    await arrived;
    const closing = app.close();
    await flush();

    try {
      // close() has stopped the server and is waiting on the open request.
      expect(server.listening).toBe(false);
      expect(emitter.offAny).not.toHaveBeenCalled();
    } finally {
      // A failed assertion must still let close() finish, or Jest never exits.
      release();
    }

    await expect(response).resolves.toBe('done');
    await closing;

    expect(emitter.offAny).toHaveBeenCalledTimes(1);
  });

  it('ignores payloads that are not MutationEvents', async () => {
    anyListener('import.job.started', { jobId: 'j1' });
    await flush();

    expect(auditLog.record).not.toHaveBeenCalled();
  });

  it('persists undecorated MutationEvent subclasses (opt-out semantics)', async () => {
    const event = new UndecoratedEvent(null, { id: 's1', title: 'A' });

    anyListener('sample.created', event);
    await flush();

    expect(auditLog.record).toHaveBeenCalledWith({
      event: 'sample.created',
      actor: { kind: 'user', userId: 'u1' },
      action: 'create',
      subject: 'Sample',
      subjectId: 's1',
      source: 'http',
      correlationId: 'corr-1',
      before: null,
      after: { id: 's1', title: 'A' },
      initiatedAt: event.initiatedAt,
      occurredAt: event.occurredAt,
    });
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('skips events opted out with @Auditable(false)', async () => {
    anyListener('sample.noisy', new OptedOutEvent(null, { id: 's1' }));
    await flush();

    expect(auditLog.record).not.toHaveBeenCalled();
  });

  it('redacts @AuditExclude fields from both snapshots', async () => {
    const event = new RedactedEvent(
      { id: 's1', title: 'Old', passwordHash: 'old-hash' },
      { id: 's1', title: 'New', passwordHash: 'new-hash' },
    );

    anyListener('sample.updated', event);
    await flush();

    const entry = auditLog.record.mock.calls[0][0];
    expect(entry.action).toBe('update');
    expect(entry.before).toEqual({ id: 's1', title: 'Old' });
    expect(entry.after).toEqual({ id: 's1', title: 'New' });
  });

  it('falls back to the unattributed actor and notifies admins when CLS is empty', async () => {
    auditContext.getActor.mockReturnValue(null);
    auditContext.getSource.mockReturnValue(null);
    auditContext.getCorrelationId.mockReturnValue(null);

    anyListener('sample.created', new UndecoratedEvent(null, { id: 's1' }));
    await flush();

    const entry = auditLog.record.mock.calls[0][0];
    expect(entry.actor).toEqual(UNATTRIBUTED_ACTOR);
    expect(entry.source).toBeNull();
    expect(entry.correlationId).toBeNull();
    expect(notifier.notify).toHaveBeenCalledWith('sample.created', 'Sample', null);
  });

  it('does not notify when persistence fails (row must land first)', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    auditContext.getActor.mockReturnValue(null);
    auditLog.record.mockRejectedValue(new Error('db down'));

    anyListener('sample.created', new UndecoratedEvent(null, { id: 's1' }));
    await flush();

    expect(notifier.notify).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('db down'));
    errorSpy.mockRestore();
  });

  it('swallows persistence failures instead of throwing into the emitter', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    auditLog.record.mockRejectedValue(new Error('insert failed'));

    expect(() => anyListener('sample.created', new UndecoratedEvent(null, { id: 's1' }))).not.toThrow();
    await flush();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('sample.created'));
    errorSpy.mockRestore();
  });

  it('retries a failed insert once without the correlation id, which comes from the caller (#1942)', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    auditLog.record.mockRejectedValueOnce(new Error('index row size exceeds maximum'));

    anyListener('sample.created', new UndecoratedEvent(null, { id: 's1' }));
    await flush();

    expect(auditLog.record).toHaveBeenCalledTimes(2);
    expect(auditLog.record.mock.calls[0][0].correlationId).toBe('corr-1');
    expect(auditLog.record.mock.calls[1][0]).toEqual({ ...auditLog.record.mock.calls[0][0], correlationId: null });
    // The first failure is still logged, with its cause and its stack.
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('index row size exceeds maximum'),
      expect.stringMatching(/\n\s*at /),
    );
    errorSpy.mockRestore();
  });

  it('gives up after the retry without the correlation id fails too (#1942)', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    auditLog.record.mockRejectedValue(new Error('db down'));

    anyListener('sample.created', new UndecoratedEvent(null, { id: 's1' }));
    await flush();

    expect(auditLog.record).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('db down'));
    errorSpy.mockRestore();
  });

  it('does not retry a failed insert that had no correlation id (#1942)', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    auditContext.getCorrelationId.mockReturnValue(null);
    auditLog.record.mockRejectedValue(new Error('db down'));

    anyListener('sample.created', new UndecoratedEvent(null, { id: 's1' }));
    await flush();

    expect(auditLog.record).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('joins array event names with the delimiter', async () => {
    anyListener(['sample', 'created'], new UndecoratedEvent(null, { id: 's1' }));
    await flush();

    expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'sample.created' }));
  });
});
