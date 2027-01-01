import { env, splitTrimFilter } from '@bge/env';
import { registerAs } from '@nestjs/config';
import Joi from 'joi';

export interface SecurityTxtConfig {
  /**
   * URL to a page acknowledging researchers who have reported vulnerabilities.
   * Optional — RFC 9116 §2.6.
   */
  acknowledgments: string;

  /**
   * One or more contact methods for security disclosures.
   * Each value must be a `mailto:`, `https:`, or `tel:` URI.
   * If empty, /.well-known/security.txt returns 404.
   */
  contact: string[];

  /**
   * URL to a PGP public key that security researchers should use
   * to encrypt their vulnerability reports.
   * Optional — RFC 9116 §2.3.
   */
  encryption: string;

  /**
   * Explicit expiry date in ISO 8601 format.
   * If not set, the service auto-computes one year from the current date.
   * Must be a future date — RFC 9116 §2.5.
   */
  expires: string;

  /**
   * URL to security-relevant job postings.
   * Optional — RFC 9116 §2.8.
   */
  hiring: string;

  /**
   * URL to the security disclosure policy for this server.
   * Recommended per RFC 9116 §2.4.
   */
  policy: string;

  /**
   * BCP 47 language tags indicating preferred languages for reports.
   * Comma-separated. Defaults to 'en'.
   * Optional — RFC 9116 §2.7.
   */
  preferredLanguages: string;
}

export default registerAs('security', () =>
  env.provideMany<SecurityTxtConfig>([
    {
      keyTo: 'contact',
      key: 'SECURITY_CONTACT',
      defaultValue: '',
      allowEmptyString: true,
      mutators: splitTrimFilter,
    },
    {
      keyTo: 'expires',
      key: 'SECURITY_EXPIRES',
      defaultValue: '',
      allowEmptyString: true,
    },
    {
      keyTo: 'policy',
      key: 'SECURITY_POLICY_URL',
      defaultValue: '',
      allowEmptyString: true,
    },
    {
      keyTo: 'encryption',
      key: 'SECURITY_ENCRYPTION_URL',
      defaultValue: '',
      allowEmptyString: true,
    },
    {
      keyTo: 'acknowledgments',
      key: 'SECURITY_ACKNOWLEDGMENTS_URL',
      defaultValue: '',
      allowEmptyString: true,
    },
    {
      keyTo: 'preferredLanguages',
      key: 'SECURITY_PREFERRED_LANGUAGES',
      defaultValue: 'en',
    },
    {
      keyTo: 'hiring',
      key: 'SECURITY_HIRING_URL',
      defaultValue: '',
      allowEmptyString: true,
    },
  ]),
);

export const securityTxtConfigValidationSchema = {
  SECURITY_CONTACT: Joi.string()
    .optional()
    .allow('')
    .description(
      'Where people can report a security problem with this server, as comma-separated mailto:, https: or tel: addresses. Left unset, the server has no /.well-known/security.txt, and the other security contact variables do nothing.',
    )
    .meta({ group: 'security-contact' }),
  SECURITY_EXPIRES: Joi.string()
    .isoDate()
    .optional()
    .allow('')
    .description(
      'When the details in security.txt stop being valid. Use a date in the future. Left unset, it is always a year ahead.',
    )
    .meta({ group: 'security-contact' }),
  SECURITY_POLICY_URL: Joi.string()
    .uri()
    .optional()
    .allow('')
    .description('The URL of a page that says how to report security problems and what you do with the reports.')
    .meta({ group: 'security-contact' }),
  SECURITY_ENCRYPTION_URL: Joi.string()
    .uri()
    .optional()
    .allow('')
    .description('The URL of a PGP public key that people can encrypt their security reports with.')
    .meta({ group: 'security-contact' }),
  SECURITY_ACKNOWLEDGMENTS_URL: Joi.string()
    .uri()
    .optional()
    .allow('')
    .description('The URL of a page that thanks the people who have reported security problems.')
    .meta({ group: 'security-contact' }),
  // No default: a schema's default is written into the environment and beats
  // the config's (#626).
  SECURITY_PREFERRED_LANGUAGES: Joi.string()
    .optional()
    .allow('')
    .description(
      'The languages you can read security reports in, as comma-separated language tags such as en or pt-BR.',
    )
    .meta({ group: 'security-contact' }),
  SECURITY_HIRING_URL: Joi.string()
    .uri()
    .optional()
    .allow('')
    .description('The URL of a page with security job openings.')
    .meta({ group: 'security-contact' }),
};
