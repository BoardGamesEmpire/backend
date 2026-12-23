import type { LiveTopicAffectedBy, LiveTopicSignals, LiveTopicType } from '@bge/live';
import { RegisterLiveTopicType } from '@bge/live';
import type { OnModuleInit } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';

/**
 * Finds every live topic type at boot and resolves a live topic string to the
 * one type that owns it (#1533).
 *
 * Types opt in with `@RegisterLiveTopicType()`, so a feature lib adds its own
 * without the live namespace importing it. Two types that share a name are
 * refused at boot; two that parse the same live topic are refused when that
 * live topic is resolved, because only a live topic string can show the overlap.
 */
@Injectable()
export class LiveTopicRegistry implements OnModuleInit {
  private byEvent: ReadonlyMap<string, readonly AffectedByEntry[]> = new Map();
  private types: readonly LiveTopicType[] = [];

  constructor(private readonly discovery: DiscoveryService) {}

  onModuleInit(): void {
    const wrappers = this.discovery.getProviders({ metadataKey: RegisterLiveTopicType.KEY });

    // One instance picked up twice is still one type, so the set dedupes by identity before names are compared.
    const found = new Set<LiveTopicType>();

    for (const wrapper of wrappers) {
      // A request-scoped or transient provider has only a half-built stand-in instance at boot, so it can't be called.
      if (!wrapper.isDependencyTreeStatic()) {
        throw new Error(
          `Live topic type ${wrapper.name} is request-scoped, transient, or depends on a provider that is. A live topic type must be a singleton.`,
        );
      }

      // The marker is only a promise. A provider that breaks it fails boot by name, rather than being dropped or
      // failing on the first subscribe (#1533).
      const instance: unknown = wrapper.instance;
      if (!isLiveTopicType(instance)) {
        throw new Error(
          `${wrapper.name} is marked with @RegisterLiveTopicType() but is not a live topic type. It needs a non-empty name, parse and authorize methods, affectedBy as an array of { event, targets } entries, each with a string event and a targets function, and, if it takes signals, signals with a decide method and a non-empty array of non-empty names.`,
        );
      }

      found.add(instance);
    }

    const names = new Set<string>();

    for (const type of found) {
      if (names.has(type.name)) {
        throw new Error(`Two live topic types are registered under the name "${type.name}". Each needs a unique name.`);
      }

      names.add(type.name);
    }

    this.types = [...found];
    this.byEvent = groupByEvent(this.types);
  }

  /** Every `affectedBy` entry of every type, grouped by the domain event it names, for the re-check to look up (#1534). */
  affectedByEvent(): ReadonlyMap<string, readonly AffectedByEntry[]> {
    return this.byEvent;
  }

  /** The registered type of that name, or null when none has it: another api process names a type by its name (#1534). */
  byName(name: string): LiveTopicType | null {
    return this.types.find((type) => type.name === name) ?? null;
  }

  /**
   * The params and type that own `topic`, or null when no type parses it.
   * Every type is asked, so an overlap throws instead of the first match
   * silently winning.
   */
  resolve(topic: string): { readonly params: unknown; readonly type: LiveTopicType } | null {
    const matches = this.types.flatMap((type) => {
      const params = type.parse(topic);

      return params === null ? [] : [{ params, type }];
    });

    if (matches.length > 1) {
      const names = matches.map(({ type }) => `"${type.name}"`).join(', ');

      throw new Error(`Live topic types ${names} each parse the live topic "${topic}". A live topic needs one owner.`);
    }

    return matches[0] ?? null;
  }

  /** The type that owns `topic`, or null when none does; throws as `resolve` does on an overlap (#1534). */
  typeOf(topic: string): LiveTopicType | null {
    return this.resolve(topic)?.type ?? null;
  }
}

/** One type's claim that a domain event may change its `authorize` answer (#1534). */
interface AffectedByEntry {
  readonly entry: LiveTopicAffectedBy;
  readonly type: LiveTopicType;
}

function groupByEvent(types: readonly LiveTopicType[]): ReadonlyMap<string, readonly AffectedByEntry[]> {
  const grouped = new Map<string, AffectedByEntry[]>();

  for (const type of types) {
    for (const entry of type.affectedBy) {
      const entries = grouped.get(entry.event) ?? [];

      entries.push({ entry, type });
      grouped.set(entry.event, entries);
    }
  }

  return grouped;
}

function isAffectedBy(value: unknown): value is LiveTopicAffectedBy {
  return (
    typeof value === 'object' &&
    value !== null &&
    'event' in value &&
    typeof value.event === 'string' &&
    value.event.length > 0 &&
    'targets' in value &&
    typeof value.targets === 'function'
  );
}

function isSignals(value: unknown): value is LiveTopicSignals {
  return (
    typeof value === 'object' &&
    value !== null &&
    'decide' in value &&
    typeof value.decide === 'function' &&
    'names' in value &&
    Array.isArray(value.names) &&
    value.names.length > 0 &&
    value.names.every((name: unknown) => typeof name === 'string' && name.length > 0)
  );
}

/** Checks every member a live topic type claims, since a marked provider's shape is not checked anywhere else (#1533). */
function isLiveTopicType(value: unknown): value is LiveTopicType {
  return (
    typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    'parse' in value &&
    typeof value.parse === 'function' &&
    'authorize' in value &&
    typeof value.authorize === 'function' &&
    'affectedBy' in value &&
    Array.isArray(value.affectedBy) &&
    value.affectedBy.every(isAffectedBy) &&
    (!('signals' in value) || value.signals === undefined || isSignals(value.signals))
  );
}
