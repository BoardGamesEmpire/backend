import { Controller, Get, Header, Headers, Query, Res, StreamableFile, UseFilters } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import type { Response } from 'express';
import { from, throwError } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { StreamMediaQueryDto } from './dto';
import { StorageExceptionFilter } from './filters/storage-exception.filter';
import { MediaObjectService } from './media-object.service';
import { RangeNotSatisfiableException } from './range/range-not-satisfiable.exception';

/**
 * Sessionless byte streaming for signed GET URLs. `@AllowAnonymous()`
 * opts out of the global ActorAuthGuard; no PoliciesGuard (the HMAC
 * signature is the authorization). `nosniff` + a server-chosen disposition
 * mitigate stored XSS.
 *
 * Answers single-range `Range` requests with 206 (#62). The stored checksum is
 * the strong `ETag`, and a range outside the file is a 416 whose
 * `Content-Range` names the size.
 */
@ApiTags('media')
@UseFilters(StorageExceptionFilter)
@Controller('media-stream')
export class MediaStreamController {
  constructor(private readonly media: MediaObjectService) {}

  @AllowAnonymous()
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Accept-Ranges', 'bytes')
  @Get()
  stream(
    @Query() query: StreamMediaQueryDto,
    @Headers('range') range: string | undefined,
    @Headers('if-range') ifRange: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return from(this.media.getVerifiedStream(query, { range, ifRange })).pipe(
      map(({ stream, contentType, contentDisposition, size, etag, range: served }) => {
        res.setHeader('ETag', etag);

        if (!served) {
          return new StreamableFile(stream, { type: contentType, disposition: contentDisposition, length: size });
        }

        res.status(Http.PartialContent);
        res.setHeader('Content-Range', `bytes ${served.start}-${served.end}/${size}`);

        return new StreamableFile(stream, {
          type: contentType,
          disposition: contentDisposition,
          length: served.end - served.start + 1,
        });
      }),
      // The service has no response to set a header on, so the 416 carries the
      // size and the header is set here before the filter renders the refusal.
      catchError((error: unknown) => {
        if (error instanceof RangeNotSatisfiableException) {
          res.setHeader('Content-Range', `bytes */${error.size}`);
        }

        return throwError(() => error);
      }),
    );
  }
}
