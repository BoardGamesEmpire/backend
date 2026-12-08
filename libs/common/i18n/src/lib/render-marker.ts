import type { I18nMessage, MessageTranslator } from '@bge/i18n-core';
import { renderI18nMessage } from '@bge/i18n-core';
import { logFailure } from '@bge/logger';
import { Logger } from '@nestjs/common';

const logger = new Logger('renderMarkerOrKey');

/**
 * A `t()` marker as text in `lang`, or its key when the catalog entry cannot
 * render (a template string-format rejects). Every edge that answers a client
 * renders its markers through this, so each answers that failure the same way.
 *
 * Never throws. A failure is logged and the key stands in for the text, as
 * nestjs-i18n answers a key it cannot find. The args stay off the wire, since
 * some carry request input.
 */
export function renderMarkerOrKey(marker: I18nMessage, i18n: MessageTranslator, lang: string): string {
  try {
    return renderI18nMessage(marker, i18n, lang);
  } catch (error) {
    logFailure(logger, `Could not render '${marker.key}' in '${lang}'`, error);
    return marker.key;
  }
}
