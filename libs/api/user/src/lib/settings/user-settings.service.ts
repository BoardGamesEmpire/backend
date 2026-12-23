import { Action, DatabaseService, ResourceType } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { serverInviteePolicies } from '@bge/invites';
import { canonicalizeTag } from '@bge/locale';
import { AbilityService } from '@bge/permissions';
import { Injectable } from '@nestjs/common';
import { Http } from '@status/codes';
import assert from 'node:assert';
import type { UpdateUserSettingsDto } from '../dto/update-user-settings.dto';
import type { UserSettingsEnvelope } from './user-settings.view';
import { toUserSettingsView, USER_SETTINGS_SELECT } from './user-settings.view';

/** The stable codes the settings' own refusals carry, so a client can tell them apart (#725). */
export const UserSettingsErrorCode = {
  LanguageInvalid: 'USER_SETTINGS_LANGUAGE_INVALID',
  LanguageUnknown: 'USER_SETTINGS_LANGUAGE_UNKNOWN',
  NothingToUpdate: 'NOTHING_TO_UPDATE',
} as const;

/** The acting user's own settings (#725). No method takes a user id, so none reaches another user's. */
@Injectable()
export class UserSettingsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
  ) {}

  async getOwn(): Promise<UserSettingsEnvelope> {
    const userId = this.abilityService.getActingUserId();
    this.abilityService.assertCurrentActorCan(Action.read, ResourceType.UserPreferences, { userId });

    return this.envelopeFor(userId);
  }

  /**
   * Writes the settings sent and leaves the rest, creating the row for a user
   * who has none, and answers with all of them. A choice looser than the
   * server's policy is stored as chosen: whatever reads it applies both.
   */
  async updateOwn(dto: UpdateUserSettingsDto): Promise<UserSettingsEnvelope> {
    assert(
      Object.keys(dto).length > 0,
      new CodedHttpException(Http.BadRequest, UserSettingsErrorCode.NothingToUpdate, t('common.at_least_one_field')),
    );

    const userId = this.abilityService.getActingUserId();
    this.abilityService.assertCurrentActorCan(Action.update, ResourceType.UserPreferences, { userId });
    // Before the write, since the answer is a read.
    this.abilityService.assertCurrentActorCan(Action.read, ResourceType.UserPreferences, { userId });

    const { language, ...fields } = dto;
    const data = language === undefined ? fields : { ...fields, languageTagId: await this.languageTagId(language) };

    // Selects no relation: with one, Prisma reads and then writes in place of
    // the database's upsert, and two first saves at once would collide on the
    // unique user id.
    await this.db.userPreferences.upsert({
      where: { userId },
      create: { userId, ...data },
      update: data,
      select: { id: true },
    });

    return this.envelopeFor(userId);
  }

  private async envelopeFor(userId: string): Promise<UserSettingsEnvelope> {
    const [row, limits] = await Promise.all([
      this.db.userPreferences.findUnique({ where: { userId }, select: USER_SETTINGS_SELECT }),
      serverInviteePolicies(this.db),
    ]);

    return { limits, settings: toUserSettingsView(row) };
  }

  /** The id of the row for a language tag, in any spelling of it, or null to clear the setting. */
  private async languageTagId(tag: string | null): Promise<string | null> {
    if (tag === null) {
      return null;
    }

    const canonical = canonicalizeTag(tag);

    if (canonical === null) {
      throw new CodedHttpException(
        Http.BadRequest,
        UserSettingsErrorCode.LanguageInvalid,
        t('errors.user_settings.language_invalid', { tag }),
      );
    }

    const languageTag = await this.db.languageTag.findUnique({ where: { tag: canonical }, select: { id: true } });

    if (languageTag === null) {
      throw new CodedHttpException(
        Http.BadRequest,
        UserSettingsErrorCode.LanguageUnknown,
        t('errors.user_settings.language_unknown', { tag: canonical }),
      );
    }

    return languageTag.id;
  }
}
