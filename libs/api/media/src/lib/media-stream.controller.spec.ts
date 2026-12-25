import { PATH_METADATA } from '@nestjs/common/constants';
import { MEDIA_STREAM_ROUTE_PATH, MediaStreamController } from './media-stream.controller';

describe('MediaStreamController', () => {
  // The api withholds this path's query, the signature among it, from logs and
  // traces, so it must be the address the stream is served at (#1973).
  it('serves the stream at the path whose query the api withholds (#1973)', () => {
    const base = Reflect.getMetadata(PATH_METADATA, MediaStreamController);
    const route = Reflect.getMetadata(PATH_METADATA, MediaStreamController.prototype.stream);

    expect(`/api/${base}${route === '/' ? '' : `/${route}`}`).toBe(MEDIA_STREAM_ROUTE_PATH);
  });
});
