import type { I18nValidationPipeOptions } from 'nestjs-i18n';

/**
 * How the api validates what a route takes: its global pipe uses these, and
 * so does any route that validates input the pipe can't reach, such as the
 * contribution a tus upload names in its metadata (#62), so the two never
 * drift apart. Decorator messages tagged with `i18nValidationMessage` are
 * resolved against the request locale by the I18nValidationExceptionFilter
 * (#142).
 */
export const ROUTE_VALIDATION_OPTIONS = {
  forbidNonWhitelisted: true,
  transform: true,
  whitelist: true,
  validationError: {
    target: false,
    value: false,
  },
  transformOptions: {
    enableImplicitConversion: true,
  },
} as const satisfies I18nValidationPipeOptions;
