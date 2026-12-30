import { Action, ResourceType } from '@bge/database';
import { WEBHOOK_EVENT_TYPES, WebhookEventType } from './../constants/webhook-event-types';
import { WebhookEventRegistry } from './webhook-event.registry';

describe('WebhookEventRegistry', () => {
  let registry: WebhookEventRegistry;

  beforeEach(() => {
    registry = new WebhookEventRegistry();
  });

  describe('has', () => {
    it('recognizes a registered event type', () => {
      expect(registry.has(WebhookEventType.EventCreated)).toBe(true);
    });

    it('rejects an unregistered name', () => {
      expect(registry.has('event.event.created')).toBe(false); // unversioned
      expect(registry.has('game.game.updated.v1')).toBe(false); // not yet wired
      expect(registry.has('nonsense')).toBe(false);
    });
  });

  describe('get / require', () => {
    it('returns the descriptor with subject and required action', () => {
      expect(registry.get(WebhookEventType.EventUpdated)).toEqual({
        type: WebhookEventType.EventUpdated,
        subject: ResourceType.Event,
        requiredAction: Action.read,
      });
    });

    it('requires read for every descriptor except those listed as stricter (#247)', () => {
      // The descriptors whose audience is narrower than the subject's readers.
      // Empty: every event goes to whoever can read its subject. Dispatch checks
      // each descriptor's action live, so a stricter one is a deliberate edit
      // here, made beside the descriptor.
      const STRICTER_THAN_READ: Partial<Record<WebhookEventType, Action>> = {};

      for (const type of registry.types()) {
        expect(registry.require(type).requiredAction).toBe(STRICTER_THAN_READ[type] ?? Action.read);
      }
    });

    it('marks only the event and household deletes as firing after their subject is soft-deleted (#538, #245)', () => {
      // Visibility skips the deleted-row guard for a marked event, so a mark on
      // any other event would deliver it about a subject that is gone.
      const firesAfterDelete = registry.types().filter((type) => registry.require(type).subjectDeleted === true);

      expect(firesAfterDelete).toEqual([WebhookEventType.EventDeleted, WebhookEventType.HouseholdDeleted]);
    });

    it('require throws for an unknown type (fail loudly)', () => {
      expect(() => registry.require('event.event.created.v9' as WebhookEventType)).toThrow(
        /no webhook event descriptor/i,
      );
    });
  });

  describe('subjectsFor', () => {
    it('collapses duplicate subjects across requested types', () => {
      const subjects = registry.subjectsFor([
        WebhookEventType.EventCreated,
        WebhookEventType.EventUpdated,
        WebhookEventType.EventDeleted,
        WebhookEventType.EventCancelled,
        WebhookEventType.EventReopened,
      ]);

      expect(subjects).toEqual([ResourceType.Event]);
    });

    it('describes product.product.imported.v1 as read on the product (#1576)', () => {
      expect(WebhookEventType.ProductImported).toBe('product.product.imported.v1');
      expect(registry.require(WebhookEventType.ProductImported)).toMatchObject({
        subject: ResourceType.Product,
        requiredAction: Action.read,
      });
    });

    it('spans subjects for the import lifecycle (Game for imported, Job for the rest)', () => {
      const subjects = registry.subjectsFor([
        WebhookEventType.GameImported,
        WebhookEventType.ImportJobStarted,
        WebhookEventType.ImportJobFailed,
        WebhookEventType.ImportBatchCompleted,
      ]);

      expect(subjects.sort()).toEqual([ResourceType.Game, ResourceType.Job].sort());
    });

    it('throws when any requested type is unregistered', () => {
      expect(() => registry.subjectsFor(['bogus.v1' as WebhookEventType])).toThrow();
    });
  });

  it('has a descriptor for every wire name — no silent no-op (single source of truth)', () => {
    // WEBHOOK_EVENT_DESCRIPTORS is a Record<WebhookEventType, …>, so this holds
    // by construction at compile time; asserting it at runtime documents the
    // invariant and catches a broken derivation.
    for (const type of WEBHOOK_EVENT_TYPES) {
      expect(registry.has(type)).toBe(true);
      expect(() => registry.require(type)).not.toThrow();
    }

    expect(registry.types().sort()).toEqual([...WEBHOOK_EVENT_TYPES].sort());
  });

  it('exposes exactly the v1 Event-domain, import-lifecycle, and household types', () => {
    expect(registry.types().sort()).toEqual(
      [
        WebhookEventType.EventCreated,
        WebhookEventType.EventDeleted,
        WebhookEventType.EventUpdated,
        WebhookEventType.EventCancelled,
        WebhookEventType.EventReopened,
        WebhookEventType.EventPolicyUpdated,
        WebhookEventType.GameImported,
        WebhookEventType.ProductImported,
        WebhookEventType.ImportJobStarted,
        WebhookEventType.ImportJobFailed,
        WebhookEventType.ImportBatchCompleted,
        WebhookEventType.HouseholdOwnershipTransferred,
        WebhookEventType.HouseholdUpdated,
        WebhookEventType.HouseholdDeleted,
        WebhookEventType.HouseholdRestored,
        WebhookEventType.HouseholdMemberAdmitted,
        WebhookEventType.HouseholdMemberRoleChanged,
        WebhookEventType.HouseholdMemberRemoved,
        WebhookEventType.HouseholdMemberCollectionSharingChanged,
      ].sort(),
    );
  });

  // The subject is the policy row, not the event: who may read the policy
  // is who may hear that it changed (#796).
  it('describes event.policy.updated.v1 as read on the event policy', () => {
    expect(WebhookEventType.EventPolicyUpdated).toBe('event.policy.updated.v1');
    expect(registry.require(WebhookEventType.EventPolicyUpdated)).toMatchObject({
      subject: ResourceType.EventPolicy,
      requiredAction: Action.read,
    });
  });

  it('describes the household lifecycle and membership types as read on the household, ids only (#245)', () => {
    const wireNames = {
      [WebhookEventType.HouseholdUpdated]: 'household.household.updated.v1',
      [WebhookEventType.HouseholdDeleted]: 'household.household.deleted.v1',
      [WebhookEventType.HouseholdRestored]: 'household.household.restored.v1',
      [WebhookEventType.HouseholdMemberAdmitted]: 'household.member.admitted.v1',
      [WebhookEventType.HouseholdMemberRoleChanged]: 'household.member.role-changed.v1',
      [WebhookEventType.HouseholdMemberRemoved]: 'household.member.removed.v1',
      // A member's collection sharing (#170), which every roster read shows.
      // Excluded games have no webhook type: the roster read keeps them from
      // the household's other readers (#868).
      [WebhookEventType.HouseholdMemberCollectionSharingChanged]: 'household.member.collection-sharing-changed.v1',
    };

    for (const [type, wireName] of Object.entries(wireNames)) {
      expect(type).toBe(wireName);
      expect(registry.require(type as WebhookEventType)).toMatchObject({
        subject: ResourceType.Household,
        requiredAction: Action.read,
      });
    }

    expect(registry.require(WebhookEventType.HouseholdDeleted).subjectDeleted).toBe(true);

    for (const type of Object.keys(wireNames).filter((name) => name !== WebhookEventType.HouseholdDeleted)) {
      expect(registry.require(type as WebhookEventType).subjectDeleted).toBeUndefined();
    }
  });
});
