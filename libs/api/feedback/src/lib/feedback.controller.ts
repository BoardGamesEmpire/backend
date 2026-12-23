import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { AbilityService, AppAbility, CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { UserAndIpThrottle } from '@bge/throttling';
import { Body, Controller, HttpCode, Logger, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from, map, Observable, tap } from 'rxjs';
import {
  FEEDBACK_IP_THROTTLE_LIMIT,
  FEEDBACK_THROTTLE_TTL_MS,
  FEEDBACK_USER_THROTTLE_LIMIT,
} from './constants/feedback.constants';
import { CreateFeedbackReportDto } from './dto/create-feedback-report.dto';
import { FeedbackReceiptDto } from './dto/feedback-receipt.dto';
import { FeedbackService } from './feedback.service';

interface SubmitFeedbackResponse {
  readonly feedbackReport: FeedbackReceiptDto;

  // Wire contract is a plain string; the return site assigns an I18nMessage marker
  // that I18nResponseInterceptor renders to a localized string before serialization.
  readonly message: string;
}

@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('feedback')
@UseGuards(PoliciesGuard)
@Controller('feedback')
export class FeedbackController {
  private readonly logger = new Logger(FeedbackController.name);

  constructor(
    private readonly feedback: FeedbackService,
    private readonly abilityService: AbilityService,
  ) {}

  @ApiOperation({
    summary: 'Submit a feedback report (crash, bug, or feature request).',
    description:
      'Idempotent when `clientRequestId` is supplied: a repeat submission with the same key returns the original ' +
      'report — same 201, same envelope, same id — instead of creating a duplicate, and does not re-notify the ' +
      'configured feedback sinks. The repeat payload is ignored (first writer wins). Keys are scoped per user.',
  })
  @ApiResponse({
    status: Http.Created,
    description:
      'Feedback report submitted successfully. Also returned for an idempotent replay, carrying the original report.',
  })
  @ApiResponse({ status: Http.BadRequest, description: 'Validation failed (includes a blank `clientRequestId`)' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Submission denied (insufficient permissions or feedback ban)' })
  @ApiResponse({ status: Http.TooManyRequests, description: 'Submission rate limit exceeded' })
  @CheckPolicies((ability: AppAbility) => ability.can(Action.create, ResourceType.FeedbackReport))
  @UserAndIpThrottle({
    userLimit: FEEDBACK_USER_THROTTLE_LIMIT,
    ipLimit: FEEDBACK_IP_THROTTLE_LIMIT,
    ttlMs: FEEDBACK_THROTTLE_TTL_MS,
  })
  @HttpCode(Http.Created)
  @Post('reports')
  submitReport(@Body() dto: CreateFeedbackReportDto): Observable<SubmitFeedbackResponse> {
    const userId = this.abilityService.getActingUserId();

    return from(this.feedback.submit(userId, dto)).pipe(
      tap((report) =>
        this.logger.log(
          `Feedback report ${report.id} (${report.category}/${report.context}) submitted by user ${userId}`,
        ),
      ),
      map((report) => ({
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- an I18nMessage marker the response interceptor renders to a string; the marker type shares nothing with string, so the cast goes through unknown (#1321)
        message: t('success.feedback.submitted') as unknown as string,
        feedbackReport: FeedbackReceiptDto.fromEntity(report),
      })),
    );
  }
}
