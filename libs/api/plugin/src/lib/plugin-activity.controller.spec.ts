import { Action, PluginActivityCounter, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard, ScopeComposer } from '@bge/permissions';
import type { PluginActivityReader, PluginActivitySnapshotEntry } from '@bge/plugin';
import type { MockAbilityService } from '@bge/testing';
import { createMockAbilityService } from '@bge/testing';
import { RequestMethod } from '@nestjs/common';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { PluginExceptionFilter } from './filters/plugin-exception.filter';
import { PluginActivityController } from './plugin-activity.controller';
import { SERVER_PLUGIN_COLUMN, SERVER_PLUGIN_LIST_SCOPE } from './policies/read-server-plugins.policy';

const SNAPSHOT: PluginActivitySnapshotEntry[] = [
  {
    plugin: { id: 'plugin-1', slug: 'acme.demo-sink' },
    last24h: [{ counter: PluginActivityCounter.OutboundCall, count: 4, errors: 1 }],
    degraded: true,
    disabledFeatureCount: 1,
    manifestUnreadable: false,
  },
];

describe('PluginActivityController (#67)', () => {
  let controller: PluginActivityController;
  let reader: jest.Mocked<Pick<PluginActivityReader, 'snapshot'>>;
  let abilityService: MockAbilityService;
  let scopeComposer: ScopeComposer;

  beforeEach(() => {
    reader = { snapshot: jest.fn().mockResolvedValue(SNAPSHOT) };
    abilityService = createMockAbilityService();
    // The real composer over the mocked ability service, so the ceiling is
    // composed as it is in a request.
    scopeComposer = new ScopeComposer(abilityService as never);
    controller = new PluginActivityController(reader as never, scopeComposer);
  });

  afterEach(() => jest.clearAllMocks());

  it('answers the plugin activity snapshot under `plugins`', async () => {
    const result = await firstValueFrom(controller.snapshot());

    expect(result).toEqual({ plugins: SNAPSHOT });
  });

  it("hands the reader the caller's ceiling, composed as the server list composes it", async () => {
    const compose = jest.spyOn(scopeComposer, 'compose');
    abilityService.getCurrentResourceConditions.mockReturnValue([{ id: 'p-1' }]);

    await firstValueFrom(controller.snapshot());
    const ceiling = reader.snapshot.mock.calls[0]?.[0];

    expect(ceiling?.()).toEqual({ AND: [{ id: 'p-1' }] });
    expect(compose).toHaveBeenCalledWith(
      ResourceType.Plugin,
      Action.read,
      SERVER_PLUGIN_LIST_SCOPE,
      SERVER_PLUGIN_COLUMN,
    );
  });

  // The spec builds the class directly, so a dropped decorator would change
  // nothing above. These read the metadata instead.
  describe('gate and wiring', () => {
    it('gates on read:Plugin for the server-only installedAt column, as the other server reads do', () => {
      const handlers = Reflect.getMetadata(CHECK_POLICIES_KEY, PluginActivityController.prototype.snapshot) as
        Array<(ability: AppAbility) => boolean> | undefined;
      expect(handlers).toHaveLength(1);

      const can = jest.fn().mockReturnValue(true);
      handlers?.[0]({ can } as unknown as AppAbility);

      expect(can).toHaveBeenCalledWith(Action.read, ResourceType.Plugin, SERVER_PLUGIN_COLUMN);
    });

    it('attaches PoliciesGuard and the plugin exception filter at the class level', () => {
      expect(Reflect.getMetadata('__guards__', PluginActivityController)).toContain(PoliciesGuard);
      expect(Reflect.getMetadata('__exceptionFilters__', PluginActivityController)).toContain(PluginExceptionFilter);
    });

    it('binds the snapshot to GET /plugin-activity', () => {
      expect(Reflect.getMetadata('path', PluginActivityController)).toBe('plugin-activity');
      expect(Reflect.getMetadata('path', PluginActivityController.prototype.snapshot)).toBe('/');
      expect(Reflect.getMetadata('method', PluginActivityController.prototype.snapshot)).toBe(RequestMethod.GET);
    });
  });
});
