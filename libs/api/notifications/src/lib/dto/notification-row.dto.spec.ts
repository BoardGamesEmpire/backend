import type {
  NotificationDto,
  NotificationMessage,
  NotificationTarget,
  UnreadNotificationDto,
} from '@bge/notifications-service';
import { AbilityService, PoliciesGuard } from '@bge/permissions';
import { createMockAbilityService, createTestingModuleWithDb } from '@bge/testing';
import type { OpenAPIObject } from '@nestjs/swagger';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { NotificationsController } from '../notifications.controller';
import { UserNotificationsService } from '../user-notifications.service';
import type { NotificationMessageDto, NotificationRowDto, UnreadNotificationRowDto } from './notification-row.dto';

type TargetDto = NonNullable<UnreadNotificationRowDto['target']>;

/** The target kind whose shapes share one model. */
type SharedModel = 'pluginConsent';

/** Every key of any member of a union. */
type KeysOf<U> = U extends unknown ? keyof U : never;

/** The type a key has across the members of a union that have it. */
type ValueOf<U, K extends PropertyKey> = U extends unknown ? (K extends keyof U ? U[K] : never) : never;

/**
 * The members of a union as one shape: a key every member has is required, and
 * a key only some have is optional (#1645).
 */
type Merged<U> = Flat<Pick<U, keyof U> & { [K in Exclude<KeysOf<U>, keyof U>]?: ValueOf<U, K> }>;

/** An object type as plain fields, whatever it is built from. */
type Flat<T> = { [K in keyof T]: T[K] };

/** True only for the same type, optional members included. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/** Each target kind with the type of its target. */
type ByKind<T extends { kind: string }> = { [K in T['kind']]: Extract<T, { kind: K }> };

/** A row's field names and which are optional, whatever the fields hold. */
type Fields<T> = { [K in keyof T]: unknown };

/** The fields whose model has the very type the api returns. */
type Plain = 'createdAt' | 'id' | 'read' | 'readAt';

const ROW_MODELS = ['UnreadNotificationRowDto', 'NotificationRowDto'];

const ROW_FIELDS = ['id', 'type', 'message', 'read', 'payload', 'createdAt'];

/** Every target kind, and the fields it always has and may have (#1608). */
const TARGETS: Record<NotificationTarget['kind'], { model: string; optional: string[]; required: string[] }> = {
  game: { model: 'GameNotificationTargetDto', required: ['gameId'], optional: [] },
  product: { model: 'ProductNotificationTargetDto', required: ['productId'], optional: [] },
  event: {
    model: 'EventNotificationTargetDto',
    required: ['eventId'],
    optional: ['occurrenceId', 'nominationId', 'chatMessageId', 'chatMessageSequence'],
  },
  household: { model: 'HouseholdNotificationTargetDto', required: ['householdId'], optional: [] },
  householdInvites: {
    model: 'HouseholdInvitesNotificationTargetDto',
    required: ['householdId', 'inviteId'],
    optional: [],
  },
  receivedInvite: {
    model: 'ReceivedInviteNotificationTargetDto',
    required: ['inviteId'],
    optional: ['eventId', 'householdId'],
  },
  importBatch: { model: 'ImportBatchNotificationTargetDto', required: ['batchId'], optional: [] },
  dataGateway: { model: 'DataGatewayNotificationTargetDto', required: ['gatewayId'], optional: [] },
  plugin: { model: 'PluginNotificationTargetDto', required: ['pluginSlug'], optional: [] },
  pluginConsent: {
    model: 'PluginConsentNotificationTargetDto',
    required: ['pluginSlug', 'consentScope'],
    optional: ['householdId'],
  },
  friendRequest: { model: 'FriendRequestNotificationTargetDto', required: ['friendshipId'], optional: [] },
  user: { model: 'UserNotificationTargetDto', required: ['userId'], optional: [] },
};

const refTo = (model: string) => `#/components/schemas/${model}`;

/** Every `$ref` under a node, and every schema a discriminator maps to. */
function refsIn(node: unknown): unknown[] {
  if (typeof node !== 'object' || node === null) {
    return [];
  }

  return Object.entries(node).flatMap(([key, value]) => {
    if (key === '$ref') {
      return [value];
    }

    return key === 'mapping' ? Object.values(value) : refsIn(value);
  });
}

describe('the OpenAPI notification row (#1608)', () => {
  let document: OpenAPIObject;

  const schema = (name: string) => {
    const found = document.components?.schemas?.[name];

    if (found === undefined || '$ref' in found) {
      throw new Error(`the document has no schema ${name}`);
    }

    return found;
  };

  const okSchema = (path: string) => {
    const ok = document.paths[path].get?.responses?.['200'];

    return ok && 'content' in ok ? ok.content?.['application/json'].schema : undefined;
  };

  beforeAll(async () => {
    const { module } = await createTestingModuleWithDb({
      controllers: [NotificationsController],
      overrideGuards: [PoliciesGuard],
      providers: [
        { provide: UserNotificationsService, useValue: {} },
        { provide: AbilityService, useValue: createMockAbilityService() },
      ],
    });
    const app = module.createNestApplication();
    await app.init();
    document = JSON.parse(JSON.stringify(SwaggerModule.createDocument(app, new DocumentBuilder().build())));
    await app.close();
  });

  it('documents the rows of the history by their model', () => {
    expect(okSchema('/notifications')).toEqual({
      type: 'object',
      required: ['notifications', 'pagination'],
      properties: {
        notifications: { type: 'array', items: { $ref: refTo('NotificationRowDto') } },
        pagination: { $ref: refTo('CursorPaginationMetaDto') },
      },
    });
  });

  it('documents the unread list as an array of its rows', () => {
    expect(okSchema('/notifications/unread')).toEqual({
      type: 'array',
      items: { $ref: refTo('UnreadNotificationRowDto') },
    });
  });

  it.each(ROW_MODELS)('requires a message of a %s, and not a target: some have nothing to open', (name) => {
    const { properties, required } = schema(name);

    expect(properties?.['message']).toMatchObject({ allOf: [{ $ref: refTo('NotificationMessageDto') }] });
    expect(properties).toHaveProperty('target');
    expect(required).toContain('message');
    expect(required).not.toContain('target');
  });

  it('requires every other field of a row, and adds when it was read, or null, to the history', () => {
    const unread = schema('UnreadNotificationRowDto');
    const history = schema('NotificationRowDto');

    expect([...(unread.required ?? [])].sort()).toEqual([...ROW_FIELDS].sort());
    expect(Object.keys(unread.properties ?? {}).sort()).toEqual([...ROW_FIELDS, 'target'].sort());
    expect([...(history.required ?? [])].sort()).toEqual([...ROW_FIELDS, 'readAt'].sort());
    expect(history.properties?.['readAt']).toMatchObject({ type: 'string', format: 'date-time', nullable: true });
  });

  it('documents a message as a title and an optional body, both text', () => {
    expect(schema('NotificationMessageDto')).toMatchObject({
      required: ['title'],
      properties: { title: { type: 'string' }, body: { type: 'string' } },
    });
  });

  // A client must accept a type it doesn't know, and #1604 adds ones that
  // aren't in the enum at all.
  it('documents the type as text rather than an enum, and the payload as an open object or null', () => {
    const { properties } = schema('UnreadNotificationRowDto');

    expect(properties?.['type']).toMatchObject({ type: 'string' });
    expect(properties?.['type']).not.toHaveProperty('enum');
    expect(properties?.['payload']).toMatchObject({ type: 'object', additionalProperties: true, nullable: true });
  });

  it.each(ROW_MODELS)('documents when a %s was created as a date and time, and whether it is read', (name) => {
    const { properties } = schema(name);

    expect(properties?.['createdAt']).toEqual({ type: 'string', format: 'date-time' });
    expect(properties?.['read']).toMatchObject({ type: 'boolean' });
  });

  it.each(ROW_MODELS)('documents the target of a %s as one of the twelve, told apart by kind', (name) => {
    const models = Object.entries(TARGETS).map(([kind, { model }]) => [kind, refTo(model)] as const);
    const { properties } = schema(name);

    expect(models).toHaveLength(12);
    expect(properties?.['target']).toEqual({
      description: expect.any(String),
      oneOf: models.map(([, $ref]) => ({ $ref })),
      discriminator: { propertyName: 'kind', mapping: Object.fromEntries(models) },
    });
  });

  it.each(Object.entries(TARGETS))('documents the fields of a %s target', (kind, { model, optional, required }) => {
    const target = schema(model);

    expect(target.properties?.['kind']).toMatchObject({ type: 'string', enum: [kind] });
    expect([...(target.required ?? [])].sort()).toEqual(['kind', ...required].sort());
    expect(Object.keys(target.properties ?? {}).sort()).toEqual(['kind', ...required, ...optional].sort());
  });

  // The one number among a target's fields (#1551).
  it('documents the chat message sequence of an event target as a whole number from 1', () => {
    expect(schema('EventNotificationTargetDto').properties?.['chatMessageSequence']).toMatchObject({
      type: 'integer',
      format: 'int32',
      minimum: 1,
    });
  });

  it('resolves every $ref in the document', () => {
    const refs = refsIn(document);

    expect(refs).toContain(refTo('DataGatewayNotificationTargetDto'));
    expect(
      refs.filter(
        (ref) =>
          !Object.keys(document.components?.schemas ?? {})
            .map(refTo)
            .includes(String(ref)),
      ),
    ).toEqual([]);
  });
});

// Checked by `tsc`, in both directions: it fails on a kind or field on one side
// only, and on a field optional on one side only. A row's `type`, `payload`,
// `message` and `target` are compared by name and optionality in the
// row checks; a message and a target have checks of their own.
describe('the notification row models against the rows the api returns (#1608)', () => {
  it('has the target kinds of NotificationTarget, no more and no fewer', () => {
    const kinds: Same<TargetDto['kind'], NotificationTarget['kind']> = true;

    expect(kinds).toBe(true);
  });

  it('has the fields of each target kind, optional where the target leaves them out', () => {
    const fields: Same<Omit<ByKind<TargetDto>, SharedModel>, Omit<ByKind<NotificationTarget>, SharedModel>> = true;

    expect(fields).toBe(true);
  });

  // A household unit's target and a user unit's share one model, whose
  // household is optional (#1645). The model has exactly the fields of the two
  // shapes together, a field optional where either shape leaves it out, and
  // the consent scopes of the two, and each shape fits it.
  it('has one model for both shapes of a plugin consent target, and each shape fits it', () => {
    type Model = ByKind<TargetDto>['pluginConsent'];
    type Shapes = ByKind<NotificationTarget>['pluginConsent'];
    const fields: Same<Flat<Model>, Merged<Shapes>> = true;
    const consentScope: Same<Model['consentScope'], Shapes['consentScope']> = true;
    const fits: [Shapes] extends [Model] ? true : false = true;

    expect([fields, consentScope, fits]).toEqual([true, true, true]);
  });

  // The markers are text by the time the response leaves the api.
  it('has the fields of a message, as text', () => {
    const fields: Same<
      { [K in keyof NotificationMessageDto]: NotificationMessageDto[K] },
      { [K in keyof NotificationMessage]: string }
    > = true;

    expect(fields).toBe(true);
  });

  // The `Pick` over the union's own keys collapses the rows' union, one member
  // per type, into a single shape.
  it('has the fields of a row, optional where the row leaves them out', () => {
    const unread: Same<
      Fields<UnreadNotificationRowDto>,
      Fields<Pick<UnreadNotificationDto, keyof UnreadNotificationDto>>
    > = true;
    const history: Same<Fields<NotificationRowDto>, Fields<Pick<NotificationDto, keyof NotificationDto>>> = true;

    expect([unread, history]).toEqual([true, true]);
  });

  it('has the types of the fields that are the same on both sides', () => {
    const plain: Same<Pick<NotificationRowDto, Plain>, Pick<NotificationDto, Plain>> = true;

    expect(plain).toBe(true);
  });
});
