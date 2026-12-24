import type { LiveAuthorization, LiveTopicAffectedBy, LiveTopicType } from '@bge/live';
import { RegisterLiveTopicType } from '@bge/live';
import { Injectable, Scope } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { LiveTopicRegistry } from './live-topic.registry';

const allowed: LiveAuthorization<null> = { allowed: true, state: null };

@Injectable()
@RegisterLiveTopicType()
class ChatType implements LiveTopicType<{ id: string }, null> {
  readonly affectedBy: readonly LiveTopicAffectedBy[] = [];
  readonly name: string = 'chat';

  authorize(): Promise<LiveAuthorization<null>> {
    return Promise.resolve(allowed);
  }

  parse(topic: string): { id: string } | null {
    return topic.startsWith('chat:') ? { id: topic.slice('chat:'.length) } : null;
  }
}

@Injectable()
@RegisterLiveTopicType()
class PollType implements LiveTopicType<{ id: string }, null> {
  readonly affectedBy: readonly LiveTopicAffectedBy[] = [];
  readonly name: string = 'poll';

  authorize(): Promise<LiveAuthorization<null>> {
    return Promise.resolve(allowed);
  }

  parse(topic: string): { id: string } | null {
    return topic.startsWith('poll:') ? { id: topic.slice('poll:'.length) } : null;
  }
}

@Injectable()
@RegisterLiveTopicType()
class SameNameType extends PollType {
  override parse(topic: string): { id: string } | null {
    return topic.startsWith('other:') ? { id: topic } : null;
  }
}

@Injectable()
@RegisterLiveTopicType()
class GreedyChatType extends ChatType {
  override readonly name = 'greedy-chat';
}

/** Not decorated, and not derived from a decorated class: discovery must ignore it even though it is a provider. */
@Injectable()
class UnmarkedType implements LiveTopicType<object, null> {
  readonly affectedBy = [];
  readonly name: string = 'unmarked';

  authorize(): Promise<LiveAuthorization<null>> {
    return Promise.resolve(allowed);
  }

  parse(topic: string): object | null {
    return topic.startsWith('unmarked:') ? {} : null;
  }
}

@Injectable({ scope: Scope.REQUEST })
@RegisterLiveTopicType()
class RequestScopedType extends UnmarkedType {
  override readonly name = 'request-scoped';
}

/** Marked but with no `parse`: the marker alone doesn't make a provider a live topic type (#1533). */
@Injectable()
@RegisterLiveTopicType()
class NoParseType {
  readonly affectedBy = [];
  readonly name = 'no-parse';

  authorize(): Promise<LiveAuthorization<null>> {
    return Promise.resolve(allowed);
  }
}

@Injectable()
@RegisterLiveTopicType()
class EmptyNameType extends ChatType {
  override readonly name = '';
}

@Injectable()
@RegisterLiveTopicType()
class NumericAffectedByType {
  readonly affectedBy = [42];
  readonly name = 'numeric-affected-by';

  authorize(): Promise<LiveAuthorization<null>> {
    return Promise.resolve(allowed);
  }

  parse(): null {
    return null;
  }
}

@Injectable()
@RegisterLiveTopicType()
class BareEventAffectedByType {
  readonly affectedBy = [{ event: 'note.changed' }];
  readonly name = 'bare-event-affected-by';

  authorize(): Promise<LiveAuthorization<null>> {
    return Promise.resolve(allowed);
  }

  parse(): null {
    return null;
  }
}

const noTargets = () => [];

@Injectable()
@RegisterLiveTopicType()
class NumericEventAffectedByType {
  readonly affectedBy = [{ event: 42, targets: noTargets }];
  readonly name = 'numeric-event-affected-by';

  authorize(): Promise<LiveAuthorization<null>> {
    return Promise.resolve(allowed);
  }

  parse(): null {
    return null;
  }
}

@Injectable()
@RegisterLiveTopicType()
class EmptyEventAffectedByType {
  readonly affectedBy = [{ event: '', targets: noTargets }];
  readonly name = 'empty-event-affected-by';

  authorize(): Promise<LiveAuthorization<null>> {
    return Promise.resolve(allowed);
  }

  parse(): null {
    return null;
  }
}

const decide = () => Promise.resolve({ outcome: 'drop' as const });

@Injectable()
@RegisterLiveTopicType()
class SignallingType extends ChatType {
  override readonly name = 'signalling';
  readonly signals = { decide, names: ['typing'] };
}

@Injectable()
@RegisterLiveTopicType()
class NullSignalsType extends ChatType {
  override readonly name = 'null-signals';
  readonly signals = null;
}

@Injectable()
@RegisterLiveTopicType()
class NoDecideSignalsType extends ChatType {
  override readonly name = 'no-decide-signals';
  readonly signals = { names: ['typing'] };
}

@Injectable()
@RegisterLiveTopicType()
class NoNamesSignalsType extends ChatType {
  override readonly name = 'no-names-signals';
  readonly signals = { decide };
}

@Injectable()
@RegisterLiveTopicType()
class EmptyNamesSignalsType extends ChatType {
  override readonly name = 'empty-names-signals';
  readonly signals = { decide, names: [] };
}

@Injectable()
@RegisterLiveTopicType()
class StringNamesSignalsType extends ChatType {
  override readonly name = 'string-names-signals';
  readonly signals = { decide, names: 'typing' };
}

@Injectable()
@RegisterLiveTopicType()
class EmptyNameSignalsType extends ChatType {
  override readonly name = 'empty-name-signals';
  readonly signals = { decide, names: ['typing', ''] };
}

@Injectable()
@RegisterLiveTopicType()
class NumericNameSignalsType extends ChatType {
  override readonly name = 'numeric-name-signals';
  readonly signals = { decide, names: [42] };
}

/** Two types that name the same domain event, so the registry groups them under it (#1534). */
@Injectable()
@RegisterLiveTopicType()
class ChatWithEventsType extends ChatType {
  override readonly affectedBy = [
    { event: 'member.removed', targets: noTargets },
    { event: 'member.added', targets: noTargets },
  ];
}

@Injectable()
@RegisterLiveTopicType()
class PollWithEventsType extends PollType {
  override readonly affectedBy = [{ event: 'member.removed', targets: noTargets }];
}

async function boot(...types: Array<new () => object>) {
  const module = await Test.createTestingModule({
    imports: [DiscoveryModule],
    providers: [LiveTopicRegistry, ...types],
  }).compile();
  const registry = module.get(LiveTopicRegistry);

  return { module, registry };
}

describe('LiveTopicRegistry (#1533)', () => {
  it('finds every registered live topic type at boot', async () => {
    const { module, registry } = await boot(ChatType, PollType, UnmarkedType);

    registry.onModuleInit();

    expect(registry.resolve('chat:1')?.type).toBe(module.get(ChatType));
    expect(registry.resolve('poll:1')?.type).toBe(module.get(PollType));
    expect(registry.resolve('unmarked:1')).toBeNull();
  });

  it('refuses to start when two live topic types share a name', async () => {
    const { registry } = await boot(PollType, SameNameType);

    expect(() => registry.onModuleInit()).toThrow(/poll/);
  });

  it('resolves a live topic to the one type that parses it', async () => {
    const { module, registry } = await boot(ChatType, PollType);
    registry.onModuleInit();

    const resolved = registry.resolve('chat:abc');

    expect(resolved?.type).toBe(module.get(ChatType));
    expect(resolved?.params).toEqual({ id: 'abc' });
  });

  it('resolves a live topic no type parses to null', async () => {
    const { registry } = await boot(ChatType, PollType);
    registry.onModuleInit();

    expect(registry.resolve('nothing:1')).toBeNull();
  });

  it('throws when two types parse the same live topic, naming both', async () => {
    const { registry } = await boot(ChatType, GreedyChatType);
    registry.onModuleInit();

    expect(() => registry.resolve('chat:1')).toThrow(/chat.*greedy-chat|greedy-chat.*chat/);
  });

  it('refuses to start when a live topic type is request-scoped, naming it', async () => {
    const { registry } = await boot(ChatType, RequestScopedType);

    expect(() => registry.onModuleInit()).toThrow(/RequestScopedType.*singleton/);
  });

  it.each([
    ['has no parse', NoParseType],
    ['has an empty name', EmptyNameType],
    ['has an affectedBy entry that is not { event, targets }', NumericAffectedByType],
    ['has an affectedBy entry with no targets function', BareEventAffectedByType],
    ['has an affectedBy entry whose event is not a string', NumericEventAffectedByType],
    ['has an affectedBy entry with an empty event', EmptyEventAffectedByType],
  ])('refuses to start when a marked provider %s, naming it (#1533)', async (_shape, type) => {
    const { registry } = await boot(ChatType, type);

    expect(() => registry.onModuleInit()).toThrow(new RegExp(`${type.name}.*not a live topic type`));
  });

  it.each([
    ['is null', NullSignalsType],
    ['has no decide function', NoDecideSignalsType],
    ['has no names', NoNamesSignalsType],
    ['has no name in its names', EmptyNamesSignalsType],
    ['has names that are not an array', StringNamesSignalsType],
    ['has an empty name among its names', EmptyNameSignalsType],
    ['has a name that is not a string', NumericNameSignalsType],
  ])('refuses to start when a marked provider whose signals %s, naming it (#1549)', async (_shape, type) => {
    const { registry } = await boot(type);

    expect(() => registry.onModuleInit()).toThrow(
      new RegExp(`${type.name}.*not a live topic type.*signals with a decide method and a non-empty array`),
    );
  });

  // Most types take no signal.
  it('starts with a type that takes signals beside one that takes none (#1549)', async () => {
    const { module, registry } = await boot(SignallingType, PollType);

    expect(() => registry.onModuleInit()).not.toThrow();
    expect(registry.typeOf('chat:1')).toBe(module.get(SignallingType));
    expect(registry.typeOf('poll:1')).toBe(module.get(PollType));
  });

  it('groups the types that list one domain event under that event name (#1534)', async () => {
    const { module, registry } = await boot(ChatWithEventsType, PollWithEventsType, UnmarkedType);
    registry.onModuleInit();

    const byEvent = registry.affectedByEvent();
    const chat = module.get(ChatWithEventsType);
    const poll = module.get(PollWithEventsType);

    expect([...byEvent.keys()].sort()).toEqual(['member.added', 'member.removed']);
    expect(byEvent.get('member.removed')?.map(({ type }) => type)).toEqual([chat, poll]);
    expect(byEvent.get('member.removed')?.map(({ entry }) => entry.event)).toEqual([
      'member.removed',
      'member.removed',
    ]);
    expect(byEvent.get('member.added')?.map(({ type }) => type)).toEqual([chat]);
  });

  it('names the type that owns a live topic, or null when none does (#1534)', async () => {
    const { module, registry } = await boot(ChatType, PollType);
    registry.onModuleInit();

    expect(registry.typeOf('chat:1')).toBe(module.get(ChatType));
    expect(registry.typeOf('nothing:1')).toBeNull();
  });

  it('finds a registered live topic type by its name, or null when none has it, for a re-check another api process asks for (#1534)', async () => {
    const { module, registry } = await boot(ChatType, PollType, UnmarkedType);
    registry.onModuleInit();

    expect(registry.byName('poll')).toBe(module.get(PollType));
    expect(registry.byName('unmarked')).toBeNull();
    expect(registry.byName('nothing')).toBeNull();
  });
});
