import { DECORATORS } from '@nestjs/swagger';
import { ChatHistoryPaginationDto } from './chat-history.dto';

describe('ChatHistoryPaginationDto (#1545)', () => {
  const published = (field: string): Record<string, unknown> =>
    Reflect.getMetadata(DECORATORS.API_MODEL_PROPERTIES, ChatHistoryPaginationDto.prototype, field);

  it('publishes hasMore and limit, and no cursor to follow: the last sequence is the cursor', () => {
    const fields: string[] = Reflect.getMetadata(
      DECORATORS.API_MODEL_PROPERTIES_ARRAY,
      ChatHistoryPaginationDto.prototype,
    );

    expect(fields.map((field) => field.replace(/^:/, '')).sort()).toEqual(['hasMore', 'limit']);
  });

  it('describes hasMore as a further message matching the request', () => {
    expect(published('hasMore')['description']).toContain('a further message matching the request');
  });
});
