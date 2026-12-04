import type { LiveTopicType } from '@bge/live';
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
          `${wrapper.name} is marked with @RegisterLiveTopicType() but is not a live topic type. It needs a non-empty name, parse and authorize methods, and affectedBy as an array of strings.`,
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
    value.affectedBy.every((event: unknown) => typeof event === 'string')
  );
}
