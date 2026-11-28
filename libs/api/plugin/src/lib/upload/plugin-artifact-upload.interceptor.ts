import { AuditContextService } from '@bge/actor-context';
import type { PluginModuleOptions } from '@bge/plugin';
import { MODULE_OPTIONS_TOKEN, PluginGrantAuthorityService, PluginInstallAuthorityError } from '@bge/plugin';
import { PluginArtifactTooLargeError } from '@bge/plugin-artifacts';
import { PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES } from '@boardgamesempire/plugin-manifest';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { Inject, Injectable, Logger } from '@nestjs/common';
import multer, { MulterError } from 'multer';
import { rmSync } from 'node:fs';
import type { Observable } from 'rxjs';
import { finalize } from 'rxjs';
import { PluginArtifactUploadInvalidError } from './plugin-artifact-upload-invalid.error';
import type { PluginArtifactUploadedFile } from './plugin-artifact-upload.storage';
import { isUploadStorageFailure, PluginArtifactUploadStorage } from './plugin-artifact-upload.storage';

const UPLOAD_FIELD = 'file';

/** Multer's single-file middleware, an Express handler. */
type UploadHandler = ReturnType<ReturnType<typeof multer>['single']>;

/**
 * The storage's own failures pass through unchanged. Every other error is a
 * request the route can't take or couldn't read (#1174): multer's own errors,
 * the parser's on a body that is broken or cut off, and the request stream's
 * when the client goes away. The exception filter answers those with localized
 * copy and a stable code, and the original stays on the cause.
 *
 * One of multer's errors has its own answer: its size limit can fire before
 * the storage's counter does (the limit is one byte over the cap), so it maps
 * to the same domain error.
 */
export const transformUploadError = (error: unknown): unknown => {
  if (isUploadStorageFailure(error)) {
    return error;
  }

  if (error instanceof MulterError && error.code === 'LIMIT_FILE_SIZE') {
    return new PluginArtifactTooLargeError(PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES);
  }

  return new PluginArtifactUploadInvalidError({ cause: error });
};

/**
 * Runs multer with `PluginArtifactUploadStorage` ahead of the handler (#1094),
 * so an uploaded plugin artifact streams to the plugins volume and the handler
 * finds it at `req.file`. A request with no multipart body (a link posted as
 * JSON) passes through untouched. Built here, not through `FileInterceptor`,
 * because the storage needs the configured plugins root from DI.
 *
 * The actor must be a server admin before multer reads a byte, so nobody else
 * can stream up to 100 MiB onto the plugins volume. A JSON request meets the
 * same check, and the receiver checks again.
 *
 * Whatever the handler's outcome, the interceptor removes the file afterwards.
 * The receiver usually has already; this is the backstop. It runs before the
 * response goes out, and a file it cannot remove is logged and left in
 * `.incoming`: an error thrown from `finalize` reaches no filter, and RxJS
 * rethrows it outside the request, which ends the process.
 */
@Injectable()
export class PluginArtifactUploadInterceptor implements NestInterceptor {
  private readonly logger = new Logger(PluginArtifactUploadInterceptor.name);
  private readonly upload: UploadHandler;

  constructor(
    @Inject(MODULE_OPTIONS_TOKEN) options: PluginModuleOptions,
    private readonly authority: PluginGrantAuthorityService,
    private readonly auditContext: AuditContextService,
  ) {
    this.upload = multer({
      storage: new PluginArtifactUploadStorage(options.pluginsRoot),
      limits: { files: 1, fields: 4, fileSize: PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES + 1 },
    }).single(UPLOAD_FIELD);
  }

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const actorId = this.auditContext.getActingUserId();
    if (!(await this.authority.isServerAdmin(actorId))) {
      throw new PluginInstallAuthorityError(actorId);
    }

    const http = context.switchToHttp();
    const request = http.getRequest<Parameters<UploadHandler>[0] & { file?: PluginArtifactUploadedFile }>();

    try {
      await new Promise<void>((resolve, reject) =>
        this.upload(request, http.getResponse(), (error: unknown) => (error ? reject(error) : resolve())),
      );
    } catch (error) {
      // Not in the callback: multer runs it twice when it finds no boundary and
      // the client then leaves, and only the first is the answer.
      throw this.uploadFailure(error);
    }

    return next.handle().pipe(finalize(() => this.removeUpload(request.file)));
  }

  private uploadFailure(error: unknown): unknown {
    const failure = transformUploadError(error);
    if (failure !== error && !(error instanceof MulterError)) {
      this.logger.warn(`Refused a plugin artifact upload the server couldn't read: ${String(error)}`);
    }

    return failure;
  }

  private removeUpload(file: PluginArtifactUploadedFile | undefined): void {
    if (file === undefined) {
      return;
    }

    try {
      rmSync(file.path, { force: true });
    } catch (err) {
      this.logger.warn(
        `The uploaded plugin artifact at ${file.path} could not be removed and stays in .incoming: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
