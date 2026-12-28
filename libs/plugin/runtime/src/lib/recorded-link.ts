/**
 * The posted link as it is recorded: without its query or fragment (#1094).
 * A presigned or tokenized link (`?X-Amz-Signature=…`, `?token=…`) carries
 * its secret there, and the record is served to everyone who may read the
 * plugin inventory. Such a link expires anyway, so its query says nothing
 * lasting about where the artifact came from. The download itself uses the
 * whole link. A secret in the path cannot be told apart from the path, and
 * is recorded with it. The inventory shows a link a plugin's author gave an
 * update check the same way (#1099).
 */
export const recordedLink = (link: string): string => {
  const url = new URL(link);
  url.search = '';
  url.hash = '';

  return url.toString();
};
