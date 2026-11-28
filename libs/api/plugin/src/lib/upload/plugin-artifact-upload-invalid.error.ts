/**
 * A multipart request the plugin artifact upload cannot take (#1094): a
 * second file, a file in a field other than `file`, too many fields, or a
 * field name or value past multer's limits. Also one it could not read
 * (#1174): a body that is not a well-formed form, or that breaks off, as when
 * the client goes away. `name` is the stable code a client can match on, and
 * `PluginExceptionFilter` renders localized copy. The original error is kept
 * as the cause: its English text may quote the request, so it never reaches
 * the client.
 */
export class PluginArtifactUploadInvalidError extends Error {
  override readonly name = 'PluginArtifactUploadInvalidError';

  constructor(options?: ErrorOptions) {
    super('The upload is not a multipart form this route takes', options);
  }
}
