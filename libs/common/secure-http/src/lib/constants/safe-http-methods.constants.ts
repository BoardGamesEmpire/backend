import type { SafeHttpMethod } from '../interfaces/safe-http-request.interface';

/**
 * Every method `SecureHttpService.request` sends, each named for itself, for
 * code that must check a method at run time: a JavaScript plugin can name
 * any method, whatever the types say (#197). Typed by `SafeHttpMethod`, so a
 * method added to or dropped from the type is a compile error here.
 */
export const SAFE_HTTP_METHODS = {
  DELETE: 'DELETE',
  GET: 'GET',
  HEAD: 'HEAD',
  OPTIONS: 'OPTIONS',
  PATCH: 'PATCH',
  POST: 'POST',
  PUT: 'PUT',
} as const satisfies { readonly [Method in SafeHttpMethod]: Method };

/** Whether `value` is a method the service sends, by its exact name. */
export function isSafeHttpMethod(value: unknown): value is SafeHttpMethod {
  return typeof value === 'string' && Object.hasOwn(SAFE_HTTP_METHODS, value);
}
