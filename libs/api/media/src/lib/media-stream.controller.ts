import { Controller, Get, Header, Headers, Query, Req, Res, StreamableFile, UseFilters } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import type { Request, Response } from 'express';
import { from, throwError } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { StreamMediaQueryDto } from './dto';
import { StorageExceptionFilter } from './filters/storage-exception.filter';
import { MediaObjectService } from './media-object.service';
import { RangeNotSatisfiableException } from './range/range-not-satisfiable.exception';

/**
 * The stream route as a request reaches it, global prefix included. Its query
 * carries the signature, which lets anyone fetch the file until it expires,
 * so the query stays out of logs and traces (#1973).
 */
export const MEDIA_STREAM_ROUTE_PATH = '/api/media-stream';

/**
 * Sessionless byte streaming for signed GET URLs. `@AllowAnonymous()`
 * opts out of the global ActorAuthGuard; no PoliciesGuard (the HMAC
 * signature is the authorization). `nosniff` + a server-chosen disposition
 * mitigate stored XSS.
 *
 * Answers single-range `Range` requests with 206 (#62). The stored checksum is
 * the strong `ETag`, and a range outside the file is a 416 whose
 * `Content-Range` names the size. Express also routes HEAD here, and range
 * handling is defined only for GET (RFC 9110 §14.2), so a HEAD request is
 * answered as the whole file whatever its `Range` says.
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
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const rangeHeaders = req.method === 'GET' ? { range, ifRange } : {};

    return from(this.media.getVerifiedStream(query, rangeHeaders)).pipe(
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
