import { NotFoundException } from '@nestjs/common';
import { ImportEntity } from '../interfaces/import-job.interface';
import { GatewayThrottledTooLongError } from './gateway-throttled-too-long.error';
import { NotAtDataGatewayError } from './not-at-data-gateway.error';
import { ImportErrorCode, importErrorMessage, sanitizeImportError } from './sanitize-import-error';

describe('sanitizeImportError', () => {
  it('classifies NotFoundException as NOT_FOUND regardless of origin', () => {
    const error = new NotFoundException('Base game source not found for gatewayId=bgg externalId=123');

    expect(sanitizeImportError(error, 'fetch')).toEqual({
      code: ImportErrorCode.NotFound,
      message: expect.any(String),
    });
    expect(sanitizeImportError(error, 'persist')).toEqual({
      code: ImportErrorCode.NotFound,
      message: expect.any(String),
    });
  });

  it('classifies a NOT_FOUND answer from a DataGateway as NOT_FOUND (#970)', () => {
    expect(sanitizeImportError(new NotAtDataGatewayError(ImportEntity.Game, 'bgg', '123'), 'fetch')).toEqual({
      code: ImportErrorCode.NotFound,
      message: 'The DataGateway has nothing with this ID.',
    });
  });

  it('classifies other fetch-origin errors as GATEWAY_ERROR', () => {
    const result = sanitizeImportError(new Error('14 UNAVAILABLE: internal-gateway.svc:50051'), 'fetch');
    expect(result.code).toBe(ImportErrorCode.GatewayError);
  });

  it('classifies giving up on a throttled DataGateway as GATEWAY_THROTTLED, not a gateway error (#928)', () => {
    expect(sanitizeImportError(new GatewayThrottledTooLongError('bgg', 24), 'fetch')).toEqual({
      code: ImportErrorCode.GatewayThrottled,
      message: 'The DataGateway stayed busy for too long. Try the import again later.',
    });
  });

  it('classifies other persist-origin errors as INTERNAL_ERROR', () => {
    const result = sanitizeImportError(
      new Error('duplicate key value violates unique constraint "games_pkey"'),
      'persist',
    );
    expect(result.code).toBe(ImportErrorCode.InternalError);
  });

  it('exposes a static, client-safe message for the cascade-cancellation code', () => {
    expect(importErrorMessage(ImportErrorCode.BaseImportFailed)).toBe(
      'Skipped because the import that added it to the batch failed.',
    );
  });

  it('never includes the raw error message in the sanitized output', () => {
    const secret = 'postgres://user:hunter2@internal-db.svc.cluster.local:5432/bge';
    const result = sanitizeImportError(new Error(secret), 'persist');

    expect(result.message).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });
});
