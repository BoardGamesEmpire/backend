import { LanguageCodeFormat, LanguageLinkOrigin, LanguageLinkStatus } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import { Logger } from '@nestjs/common';
import type { SearchLanguageFormats } from './search-language.service';
import { SearchLanguageService } from './search-language.service';

const GATEWAY_ID = 'gw-test';

function accepts(...acceptedLanguageCodeFormats: LanguageCodeFormat[]): SearchLanguageFormats {
  return { acceptedLanguageCodeFormats, passthroughSearchLanguage: null };
}

/** A Resolved link's row, as the service reads it. */
function link(
  value: string,
  tag: string,
  format: LanguageCodeFormat = LanguageCodeFormat.Name,
  origin: LanguageLinkOrigin = LanguageLinkOrigin.Interview,
) {
  return { format, origin, tag: { tag }, value };
}

describe('SearchLanguageService', () => {
  let service: SearchLanguageService;
  let db: MockDatabaseService;
  let warn: jest.SpyInstance;

  beforeEach(async () => {
    const testing = await createTestingModuleWithDb({ providers: [SearchLanguageService] });

    db = testing.db;
    service = testing.module.get(SearchLanguageService);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    db.languageGatewayLink.findMany.mockResolvedValue([]);
  });

  afterEach(() => jest.restoreAllMocks());

  function givenLinks(...links: ReturnType<typeof link>[]): void {
    db.languageGatewayLink.findMany.mockResolvedValue(links as never);
  }

  function expectNoRead(): void {
    expect(db.languageGatewayLink.findMany).not.toHaveBeenCalled();
  }

  describe("from the DataGateway's own links", () => {
    it("sends the DataGateway's own value for the tag (#39)", async () => {
      givenLinks(link('German', 'de'));

      await expect(service.translate(GATEWAY_ID, 'de', accepts(LanguageCodeFormat.Name))).resolves.toBe('German');
    });

    it("prefers an earlier format's shorter form to a later format's exact match", async () => {
      givenLinks(link('fr-CA', 'fr-CA', LanguageCodeFormat.IetfBcp47), link('French', 'fr'));

      await expect(
        service.translate(GATEWAY_ID, 'fr-CA', accepts(LanguageCodeFormat.Name, LanguageCodeFormat.IetfBcp47)),
      ).resolves.toBe('French');
    });

    it("prefers a tag's own link to a shorter form's in one format", async () => {
      givenLinks(link('Portuguese', 'pt'), link('Brazilian Portuguese', 'pt-BR'));

      await expect(service.translate(GATEWAY_ID, 'pt-BR', accepts(LanguageCodeFormat.Name))).resolves.toBe(
        'Brazilian Portuguese',
      );
    });

    // Most DataGateways read zh as Simplified Chinese, so a Traditional tag
    // tries every Traditional link first, and an English one its bare language.
    it.each([
      { sent: 'zh-TW', linked: ['zh', 'zh-Hant'], expected: 'zh-Hant' },
      { sent: 'zh-CN', linked: ['zh', 'zh-Hans'], expected: 'zh-Hans' },
      { sent: 'zh-Hant', linked: ['zh', 'zh-TW'], expected: 'zh-TW' },
      { sent: 'zh-Hant', linked: ['zh', 'zh-HK', 'zh-TW'], expected: 'zh-TW' },
      { sent: 'zh-HK', linked: ['zh', 'zh-CN', 'zh-TW'], expected: 'zh-TW' },
      { sent: 'zh-Hant', linked: ['zh', 'zh-CN'], expected: 'zh' },
      { sent: 'zh-Hans', linked: ['zh', 'zh-CN', 'zh-TW'], expected: 'zh' },
      { sent: 'zh-Hans', linked: ['zh-CN', 'zh-TW'], expected: 'zh-CN' },
      { sent: 'zh-Hans-TW', linked: ['zh', 'zh-Hant', 'zh-TW'], expected: 'zh' },
      { sent: 'en-GB', linked: ['en', 'en-US'], expected: 'en' },
      { sent: 'qaa-US', linked: ['qaa'], expected: 'qaa' },
    ])('asks for $expected for $sent, of $linked (#39)', async ({ sent, linked, expected }) => {
      givenLinks(...linked.map((tag) => link(`name of ${tag}`, tag)));

      await expect(service.translate(GATEWAY_ID, sent, accepts(LanguageCodeFormat.Name))).resolves.toBe(
        `name of ${expected}`,
      );
    });

    // Another region's words aren't what was asked for, and neither is
    // another script's.
    it.each([
      { sent: 'pt-BR', linked: ['pt-PT'] },
      { sent: 'zh-Hans', linked: ['zh-Hant', 'zh-TW'] },
      { sent: 'en', linked: ['en-US'] },
    ])('takes no link for $sent of $linked', async ({ sent, linked }) => {
      givenLinks(...linked.map((tag) => link(`name of ${tag}`, tag)));

      await expect(service.translate(GATEWAY_ID, sent, accepts(LanguageCodeFormat.Name))).resolves.toBeUndefined();
    });

    // One Language holds no and nb: BoardGameGeek's Norwegian is linked to no,
    // and IGDB's to nb.
    it.each([
      { sent: 'nb', linked: ['no'], expected: 'no' },
      { sent: 'nb-NO', linked: ['no'], expected: 'no' },
      { sent: 'no', linked: ['nb'], expected: 'nb' },
      { sent: 'nb', linked: ['no', 'nb'], expected: 'nb' },
    ])("asks by the Language's other tag, $expected for $sent of $linked (#39)", async ({ sent, linked, expected }) => {
      givenLinks(...linked.map((tag) => link(`name of ${tag}`, tag)));

      await expect(service.translate(GATEWAY_ID, sent, accepts(LanguageCodeFormat.Name))).resolves.toBe(
        `name of ${expected}`,
      );
    });

    it("takes an interview's link before an import's", async () => {
      givenLinks(
        link('Deutsch', 'de', LanguageCodeFormat.Name, LanguageLinkOrigin.Import),
        link('German', 'de', LanguageCodeFormat.Name, LanguageLinkOrigin.Interview),
      );

      await expect(service.translate(GATEWAY_ID, 'de', accepts(LanguageCodeFormat.Name))).resolves.toBe('German');
    });

    it('takes the lowest value of two alike', async () => {
      givenLinks(link('German', 'de'), link('Deutsch', 'de'));

      await expect(service.translate(GATEWAY_ID, 'de', accepts(LanguageCodeFormat.Name))).resolves.toBe('Deutsch');
    });

    it("ignores a link that isn't resolved, one in another format and another DataGateway's", async () => {
      await service.translate(GATEWAY_ID, 'de', accepts(LanguageCodeFormat.Name, LanguageCodeFormat.Iso6391));

      expect(db.languageGatewayLink.findMany).toHaveBeenCalledTimes(1);
      expect(db.languageGatewayLink.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            gatewayId: GATEWAY_ID,
            status: LanguageLinkStatus.Resolved,
            format: { in: [LanguageCodeFormat.Name, LanguageCodeFormat.Iso6391] },
            tag: {
              OR: [{ tag: 'de' }, { tag: { startsWith: 'de-' } }, { language: { tags: { some: { tag: 'de' } } } }],
            },
          },
        }),
      );
    });
  });

  describe('computed, when no link names the language', () => {
    it.each([
      { formats: [LanguageCodeFormat.IetfBcp47], sent: 'PT-br', expected: 'pt-BR' },
      { formats: [LanguageCodeFormat.Iso6391], sent: 'PT-br', expected: 'pt' },
      { formats: [LanguageCodeFormat.Iso6391], sent: 'yue', expected: undefined },
      { formats: [LanguageCodeFormat.Iso6393], sent: 'yue', expected: 'yue' },
      { formats: [LanguageCodeFormat.Iso6393], sent: 'de-AT', expected: 'deu' },
      // Neither is a core language, so the server may hold no tag for them.
      { formats: [LanguageCodeFormat.Iso6393], sent: 'is', expected: 'isl' },
      { formats: [LanguageCodeFormat.Iso6393], sent: 'kk-KZ', expected: 'kaz' },
      // Toki Pona is in ISO 639-3, but the registry package is too old to hold it.
      { formats: [LanguageCodeFormat.Iso6393], sent: 'tok', expected: 'tok' },
      // Well formed, but no language has the code.
      { formats: [LanguageCodeFormat.Iso6391], sent: 'xq', expected: undefined },
      { formats: [LanguageCodeFormat.Iso6393], sent: 'xq', expected: undefined },
      { formats: [LanguageCodeFormat.Name], sent: 'de', expected: undefined },
      { formats: [LanguageCodeFormat.NativeName], sent: 'de', expected: undefined },
      { formats: [LanguageCodeFormat.Name, LanguageCodeFormat.Iso6391], sent: 'de', expected: 'de' },
    ])('answers $expected for $sent in $formats', async ({ formats, sent, expected }) => {
      await expect(service.translate(GATEWAY_ID, sent, accepts(...formats))).resolves.toBe(expected);
    });

    it('goes on to the next format when ISO 639 has no code for the language', async () => {
      await expect(
        service.translate(GATEWAY_ID, 'xq', accepts(LanguageCodeFormat.Iso6391, LanguageCodeFormat.IetfBcp47)),
      ).resolves.toBe('xq');
    });
  });

  describe('without a read', () => {
    it('sends nothing to a DataGateway that declared no formats', async () => {
      await expect(service.translate(GATEWAY_ID, 'de', accepts())).resolves.toBeUndefined();
      expectNoRead();
    });

    it.each([{ formats: [] }, { formats: [LanguageCodeFormat.Name] }])(
      'sends the canonical tag to a DataGateway that takes any, declaring $formats',
      async ({ formats }) => {
        await expect(
          service.translate(GATEWAY_ID, 'PT-br', {
            acceptedLanguageCodeFormats: formats,
            passthroughSearchLanguage: true,
          }),
        ).resolves.toBe('pt-BR');
        expectNoRead();
      },
    );

    // The long one is well formed, so only its length refuses it: gRPC and job
    // payloads don't pass the API's own limit (#1969).
    const tooLong = 'en-x-abcdefgh-abcdefgh-abcdefgh-abcd';

    it.each([{ sent: undefined }, { sent: '' }, { sent: 'english' }, { sent: tooLong }])(
      'sends nothing for $sent, with passthrough too',
      async ({ sent }) => {
        await expect(
          service.translate(GATEWAY_ID, sent, accepts(LanguageCodeFormat.IetfBcp47)),
        ).resolves.toBeUndefined();
        await expect(
          service.translate(GATEWAY_ID, sent, { acceptedLanguageCodeFormats: [], passthroughSearchLanguage: true }),
        ).resolves.toBeUndefined();
        expectNoRead();
      },
    );

    it('holds a tag to the limit by its trimmed length', async () => {
      expect(tooLong).toHaveLength(36);

      await expect(
        service.translate(GATEWAY_ID, `  ${tooLong.slice(0, -1)}  `, accepts(LanguageCodeFormat.IetfBcp47)),
      ).resolves.toBe(tooLong.slice(0, -1));
    });
  });

  describe('when a read fails', () => {
    it("still computes a code when the links can't be read (#39)", async () => {
      db.languageGatewayLink.findMany.mockRejectedValue(new Error('links down'));

      await expect(service.translate(GATEWAY_ID, 'de', accepts(LanguageCodeFormat.IetfBcp47))).resolves.toBe('de');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('links down'));
    });
  });
});
