import { DatabaseModule } from '@bge/database';
import { AbilityFactory, AbilityService, PermissionsService, PoliciesGuard, ScopeComposer } from '@bge/permissions';
import { QuotaService } from '@bge/quota';
import { EncryptionService } from '@bge/services';
import { createMockAbilityService, createTestingModuleWithDb } from '@bge/testing';
import { WebhooksModule } from '@bge/webhooks';
import { WebhookDeliveryJudge } from './webhook-delivery-judge';
import { WebhookSubscriptionController } from './webhook-subscription.controller';
import { WebhookSubscriptionService } from './webhook-subscription.service';

describe('WebhookSubscriptionController', () => {
  let controller: WebhookSubscriptionController;

  beforeEach(async () => {
    const { module } = await createTestingModuleWithDb({
      imports: [DatabaseModule, WebhooksModule],
      providers: [
        WebhookSubscriptionService,
        WebhookDeliveryJudge,
        ScopeComposer,
        {
          provide: EncryptionService,
          useValue: { encrypt: jest.fn(), decrypt: jest.fn() },
        },
        { provide: AbilityService, useValue: createMockAbilityService() },
        { provide: PermissionsService, useValue: { loadApiKeyScopeGraphs: jest.fn() } },
        { provide: QuotaService, useValue: { consume: jest.fn(), emitSoftOverages: jest.fn(), take: jest.fn() } },
        AbilityFactory,
      ],
      controllers: [WebhookSubscriptionController],
      overrideGuards: [PoliciesGuard],
    });

    controller = module.get(WebhookSubscriptionController);
  });

  it('should be defined', () => {
    expect(controller).toBeTruthy();
  });
});
