import { NotificationType } from '@bge/database';
import type { I18nMessage, I18nTranslations } from '@bge/i18n';
import { FALLBACK_LOCALE, I18N_CATALOG_DIR, renderI18nMessage } from '@bge/i18n';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { I18nModule, I18nService } from 'nestjs-i18n';
import type { ImportFailedPayload } from '../interfaces';
import { DESCRIBE_CASES } from './describe-cases.fixture';
import type { NotificationDescription } from './index';
import { describeNotification, UNDESCRIBED_NOTIFICATION } from './index';

const AS_WRITTEN = '$t(x) {y}';

/** A value as a notification row gives it back: its markers are plain objects. */
function throughJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

describe('describeNotification (real catalog, #1608)', () => {
  let moduleRef: TestingModule;
  let i18n: I18nService<I18nTranslations>;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        I18nModule.forRoot({
          fallbackLanguage: FALLBACK_LOCALE,
          loaderOptions: { path: I18N_CATALOG_DIR, watch: false },
        }),
      ],
    }).compile();
    await moduleRef.init();
    i18n = moduleRef.get(I18nService);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  const render = (marker: I18nMessage) => renderI18nMessage(marker, i18n, FALLBACK_LOCALE);

  // The whole text is compared, since nestjs-i18n shows a placeholder with no
  // arg of its name as nothing at all.
  it.each(DESCRIBE_CASES)('$type reads as plain language: $name', ({ payload, text, type }) => {
    const { body, title } = describeNotification(type, throughJson(payload)).message;
    const rendered = { title: render(title), ...(body && { body: render(body) }) };

    expect(rendered).toEqual(text);
    expect(rendered.title).not.toBe(title.key);
    for (const shown of Object.values(rendered)) {
      expect(shown).not.toMatch(/\bnull\b|undefined/);
      expect(shown).not.toMatch(/\{\w+\}/);
    }
  });

  it.each(Object.values(NotificationType))('%s with an empty payload is described in full or not at all', (type) => {
    let description: NotificationDescription;
    try {
      description = describeNotification(type, JSON.parse('{}'));
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);

      return;
    }

    const { body, title } = description.message;
    for (const marker of body ? [title, body] : [title]) {
      expect(render(marker)).not.toMatch(/\bnull\b|undefined/);
    }

    for (const value of Object.values(description.target ?? {})) {
      expect(typeof value).toBe('string');
    }
  });

  it('gives a notification it cannot describe a title', () => {
    expect(render(UNDESCRIBED_NOTIFICATION.message.title)).toBe('You have a new notification');
  });

  it("renders a failed import's stored message as text", () => {
    const payload = DESCRIBE_CASES.find(({ type }) => type === NotificationType.ImportFailed)?.payload;
    const { body } = describeNotification(
      NotificationType.ImportFailed,
      throughJson(payload as ImportFailedPayload),
    ).message;

    expect(body && render(body)).toBe('The requested game could not be found on the gateway.');
  });

  it('shows an event title as written', () => {
    const { message } = describeNotification(NotificationType.EventCreated, {
      eventId: 'event-1',
      eventTitle: AS_WRITTEN,
    });

    expect(render(message.title)).toBe('New event: $t(x) {y}');
  });

  it('shows a game title and its subtitle as written', () => {
    const { message } = describeNotification(NotificationType.GameNominated, {
      eventId: 'event-1',
      eventTitle: AS_WRITTEN,
      nominatedGameSubtitle: AS_WRITTEN,
      nominatedGameTitle: AS_WRITTEN,
      nominationId: 'nomination-1',
    });

    expect(render(message.title)).toBe('$t(x) {y}: $t(x) {y} was nominated for $t(x) {y}');
  });
});
