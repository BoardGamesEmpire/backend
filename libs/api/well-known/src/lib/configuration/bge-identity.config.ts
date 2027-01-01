import { env } from '@bge/env';
import { registerAs } from '@nestjs/config';
import Joi from 'joi';

/**
 * Semver, permitting an optional pre-release and/or build-metadata suffix so
 * legitimate bounds like `0.1.0-alpha.3` are accepted (BGE itself versions with
 * `-alpha.N`). A bare `MAJOR.MINOR.PATCH` is the common case.
 */
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Trim surrounding whitespace so a whitespace-only value collapses to '' (no bound). */
const trim = (value: string): string => value.trim();

export interface BgeIdentityConfig {
  /**
   * Maximum semver client version this server accepts. Clients newer than
   * this refuse to proceed. Empty string means no maximum (advertised as
   * null in the discovery document).
   */
  maxClientVersion: string;

  /**
   * Minimum semver client version this server accepts. Clients older than
   * this refuse to proceed past server-add. Empty string means no minimum
   * (advertised as null in the discovery document).
   */
  minClientVersion: string;
}

export default registerAs('bgeIdentity', () =>
  env.provideMany<BgeIdentityConfig>([
    {
      keyTo: 'minClientVersion',
      key: 'BGE_MIN_CLIENT_VERSION',
      defaultValue: '',
      allowEmptyString: true,
      mutators: trim,
    },
    {
      keyTo: 'maxClientVersion',
      key: 'BGE_MAX_CLIENT_VERSION',
      defaultValue: '',
      allowEmptyString: true,
      mutators: trim,
    },
  ]),
);

// `.trim()` normalizes whitespace-only values to '' (which `.allow('')` permits
// as "no bound"); any non-empty value must be semver, so misconfigurations like
// `latest` or `v1` fail fast at boot rather than reaching the discovery document.
const clientVersionBound = Joi.string().trim().pattern(SEMVER_PATTERN, 'a version such as 1.2.3').allow('').optional();

export const bgeIdentityConfigValidationSchema = {
  BGE_MIN_CLIENT_VERSION: clientVersionBound
    .description(
      'The oldest client version this server accepts. The server announces it, and an older client refuses to go on. Left unset, no client is too old.',
    )
    .meta({ group: 'server' }),
  BGE_MAX_CLIENT_VERSION: clientVersionBound
    .description(
      'The newest client version this server accepts. The server announces it, and a newer client refuses to go on. Left unset, no client is too new.',
    )
    .meta({ group: 'server' }),
};
