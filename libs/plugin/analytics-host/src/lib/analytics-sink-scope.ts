import { PluginActorScope, SystemActorScope } from '@bge/actor-context';
import { runAsServerPlugin } from '@bge/plugin';
import { Injectable } from '@nestjs/common';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Where a sink plugin's code runs (#49): as the plugin, and where nothing of
 * whoever caused the call can be seen. A sink's members are the plugin's own
 * code wherever they are read, so reading one goes through here as a delivery
 * does.
 */
@Injectable()
export class AnalyticsSinkScope {
  /**
   * Runs work in the async context this was built in, the server's startup.
   * A new actor scope alone keeps the rest of the request's context store, and
   * the request logger's own store, whose lines carry the request, would
   * follow the work and whatever the sink logs. This leaves them all.
   */
  private readonly outsideTheRequest = AsyncLocalStorage.snapshot();

  constructor(
    private readonly systemActorScope: SystemActorScope,
    private readonly pluginActorScope: PluginActorScope,
  ) {}

  /** `reason` names what the server is doing, for the plugin's trigger. */
  run<T>(pluginId: string, reason: string, work: () => T): T {
    // The system scope gives the work an actor and a correlation id of its own,
    // and the plugin scope takes both from the scope around it, so it goes
    // inside. Neither touches the trace, and a request's spans carry its
    // correlation id and trace id, which lead back to it, so the work starts
    // from the root context.
    return this.outsideTheRequest(() =>
      context.with(ROOT_CONTEXT, () =>
        this.systemActorScope.run(reason, () => runAsServerPlugin(this.pluginActorScope, pluginId)(reason, work)),
      ),
    );
  }
}
