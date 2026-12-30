import { plainToInstance } from 'class-transformer';
import type { ValidationError } from 'class-validator';
import { validateSync } from 'class-validator';
import { ProductImportStartDto } from './product-import-start.dto';

const CORRELATION_ID = '0198c0de-0000-7000-8000-000000000001';

const read = (body: object) =>
  plainToInstance(
    ProductImportStartDto,
    { correlationId: CORRELATION_ID, ...body },
    { enableImplicitConversion: true },
  );

/** The names of the failed checks, nested ones included. */
const failures = (body: object): string[] => {
  const constraints = (errors: ValidationError[]): string[] =>
    errors.flatMap((error) => [...Object.keys(error.constraints ?? {}), ...constraints(error.children ?? [])]);

  return constraints(validateSync(read(body)));
};

describe('ProductImportStartDto (#1576)', () => {
  const product = { gatewayId: 'bgg', externalId: 'thing:1' };

  it('takes several products, and trims their ids', () => {
    const body = { products: [{ gatewayId: ' bgg ', externalId: ' thing:1 ' }, product] };

    expect(failures(body)).toEqual([]);
    expect(read(body).products[0]).toMatchObject(product);
  });

  // The count is the controller's to refuse, with its own code.
  it('leaves a long list to the controller', () => {
    expect(failures({ products: Array.from({ length: 101 }, () => product) })).toEqual([]);
  });

  it.each<[string, object, string]>([
    ['no products', {}, 'arrayNotEmpty'],
    ['an empty list', { products: [] }, 'arrayNotEmpty'],
    ['an empty entry', { products: [[]] }, 'isObject'],
    ['a product without an id', { products: [{ gatewayId: 'bgg' }] }, 'isNotEmpty'],
    ['a blank DataGateway', { products: [{ gatewayId: ' ', externalId: '1' }] }, 'isNotEmpty'],
    ['an id too long', { products: [{ gatewayId: 'bgg', externalId: 'x'.repeat(129) }] }, 'maxLength'],
    ['a correlationId that is no UUID', { products: [product], correlationId: 'x' }, 'isUuid'],
    ['a search language too long', { products: [product], searchLanguage: 'a'.repeat(200) }, 'maxLength'],
  ])('refuses %s', (_case, body, constraint) => {
    expect(failures(body)).toContain(constraint);
  });

  it('reads a null search language as null, not as text (#39)', () => {
    expect(read({ products: [product], searchLanguage: null }).searchLanguage).toBeNull();
  });
});
