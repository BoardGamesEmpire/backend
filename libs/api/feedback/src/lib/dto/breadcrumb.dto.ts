import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent } from '@bge/shared';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsISO8601, IsNotEmpty, IsObject, IsOptional, IsString } from 'class-validator';

/**
 * Wire-format log level for a `Breadcrumb`. Values are camelCase to match
 * the client's `BgeLogLevel.toWire()` output exactly. This intentionally
 * diverges from the backend's PascalCase enum convention because the enum
 * is client-authored — see the Dart docstring on `BgeLogLevel` in
 * `packages/core/observability/lib/src/logging/bge_log_level.dart`.
 */
export enum BreadcrumbLogLevel {
  Verbose = 'verbose',
  Debug = 'debug',
  Info = 'info',
  Warn = 'warn',
  Error = 'error',
}

/**
 * One sanitized log record carried alongside a `CreateFeedbackReportDto`.
 *
 * Mirrors the client `Breadcrumb` from
 * `packages/core/observability/lib/src/breadcrumbs/breadcrumb.dart`. Email
 * masking on `message` and key-based redaction on `sanitizedContext` are
 * performed client-side at *capture* time — by the time a breadcrumb
 * reaches this DTO, it is already scrubbed. The backend only enforces
 * structural correctness; aggregate size is capped on the parent array via
 * `@MaxJsonBytes(FEEDBACK_BREADCRUMBS_MAX_BYTES)`.
 */
export class BreadcrumbDto {
  @ApiProperty({
    description: 'When the underlying log record was emitted (ISO 8601, UTC).',
    example: '2026-06-13T10:00:00.000Z',
  })
  @IsISO8601({}, { message: i18nValidationMessage('validation.isISO8601') })
  timestamp!: string;

  @ApiProperty({
    enum: BreadcrumbLogLevel,
    description: 'Client log level, collapsed onto the five-level BGE scheme. camelCase wire form.',
  })
  @IsEnum(BreadcrumbLogLevel, { message: i18nValidationMessage('validation.isEnum') })
  level!: BreadcrumbLogLevel;

  @ApiProperty({
    description: 'Dotted hierarchical logger name (e.g. "bge.storage.sync_queue").',
    example: 'bge.storage.sync_queue',
  })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  loggerName!: string;

  @ApiProperty({
    description: 'Log message, post client-side email-pattern masking.',
  })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  message!: string;

  @ApiPropertyOptional({
    description: 'Structured log context, post client-side key-based redaction. Nullable per Dart wire form.',
    type: 'object',
    additionalProperties: true,
    nullable: true,
  })
  // Keeps keys named after Object.prototype methods, which the global pipe drops (#1694).
  @TransformAsSent()
  @IsOptional()
  @IsObject({ message: i18nValidationMessage('validation.isObject') })
  sanitizedContext?: Record<string, unknown> | null;
}
