import { DECORATORS } from '@nestjs/swagger';
import { ProductSearchResponseDto } from './product-search-response.dto';
import { SearchResponseDto } from './search-response.dto';

// OpenAPI 3.0 requires `items` on every array schema, and a client generator
// can refuse the whole API document over one without it (#1574).
describe('resultsBySource in the API document', () => {
  it.each([
    ['a game search', SearchResponseDto],
    ['a product search', ProductSearchResponseDto],
  ])('says what the arrays of %s hold', (_label, dto) => {
    const schema = Reflect.getMetadata(DECORATORS.API_MODEL_PROPERTIES, dto.prototype, 'resultsBySource');

    expect(schema.additionalProperties).toEqual({ type: 'array', items: { type: 'object' } });
  });
});
