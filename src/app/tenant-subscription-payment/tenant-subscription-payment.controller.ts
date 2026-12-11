import {
	Body,
	Controller,
	ForbiddenException,
	Get,
	Param,
	Patch,
	Post,
	Query,
	Res,
	UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';

import { ApiResponseHelper } from '@/common/helpers/response.helper';
import { CurrentUser } from '@/common/decorators/current-user.decorator';
import { SkipSubscriptionCheck } from '@/common/decorators/skip-subscription-check.decorator';

import { TenantSubscriptionPaymentService } from './tenant-subscription-payment.service';
import {
	ApproveSubscriptionPaymentDTO,
	CapturePaypalOrderDTO,
	CreatePaypalOrderDTO,
	RecordGroupPaymentDTO,
	RejectSubscriptionPaymentDTO,
	SubscriptionPaymentDashboardQueryDTO,
	UploadSubscriptionPaymentDTO,
	VoidSubscriptionPaymentDTO,
} from './dto/tenant-subscription-payment.dto';
import { TenantSubscriptionPayment } from './tenant-subscription-payment.model';

function requireAdmin(current: any) {
	if (current?.type !== 'admin') throw new ForbiddenException('Admin token required.');
}

function resolveTenantScope(current: any, requestedTenantUuid?: string): string | undefined {
	if (current?.type === 'admin') return requestedTenantUuid;
	if (current?.type === 'user') return current.tenant_uuid;
	throw new ForbiddenException('Invalid token type.');
}

function assertOwnsPayment(current: any, existing: TenantSubscriptionPayment) {
	if (current?.type === 'admin') return;
	if (current?.type === 'user' && current.tenant_uuid === existing.tenant_uuid) return;
	throw new ForbiddenException('Payment belongs to a different tenant.');
}

@ApiTags('Tenant Subscription Payment')
@ApiBearerAuth('access-token')
@UseGuards(AuthGuard('jwt'))
@Controller('tenant-subscription-payment')
export class TenantSubscriptionPaymentController {
	constructor(private readonly service: TenantSubscriptionPaymentService) {}

	@Get('/dashboard')
	@SkipSubscriptionCheck()
	@ApiOperation({
		summary:
			'Dashboard list. Admin: cross-tenant. User: auto-scoped to own tenant. Filters: tenant_uuid, payment_status, date range, keywords, pagination.',
	})
	async dashboard(
		@Res() res: Response,
		@Query() filters: SubscriptionPaymentDashboardQueryDTO,
		@CurrentUser() current: any
	) {
		try {
			const scoped: SubscriptionPaymentDashboardQueryDTO = {
				...filters,
				tenant_uuid: resolveTenantScope(current, filters.tenant_uuid),
			};
			const output = await this.service.listDashboard(scoped);
			return ApiResponseHelper.sendResponse(res, output);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Get('/view/:uuid')
	@SkipSubscriptionCheck()
	@ApiOperation({ summary: 'View payment record.' })
	@ApiParam({ name: 'uuid', required: true })
	async view(@Res() res: Response, @Param('uuid') uuid: string, @CurrentUser() current: any) {
		try {
			const row = await this.service.findByUuid(uuid);
			if (!row) return ApiResponseHelper.sendNotFound(res, 'Payment not found.');
			assertOwnsPayment(current, row);
			return ApiResponseHelper.sendResponse(res, row);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Post('/upload')
	@SkipSubscriptionCheck()
	@ApiOperation({
		summary:
			'Submit a subscription-payment record (plan change). JSON body — the receipt file was previously uploaded via POST /api/ai-extraction/receipt; pass its `payment_attachment_url` here along with the tenant-adjusted extraction fields and `amount_paid`. Server stamps `payment_category=change`.',
	})
	@ApiBody({ type: UploadSubscriptionPaymentDTO })
	async upload(
		@Res() res: Response,
		@Body() data: UploadSubscriptionPaymentDTO,
		@CurrentUser() current: any
	) {
		try {
			const tenant_uuid = resolveTenantScope(current, data.tenant_uuid);
			if (!tenant_uuid) return ApiResponseHelper.sendBadRequest(res, 'tenant_uuid is required.');

			const { payment, warnings } = await this.service.upload({
				tenant_uuid,
				subscription_plan_uuid: data.subscription_plan_uuid,
				amount_paid: data.amount_paid,
				payment_attachment_url: data.payment_attachment_url,
				payment_reference_number: data.payment_reference_number,
				payee_account_number: data.payee_account_number,
				payment_method: data.payment_method,
				payment_method_name: data.payment_method_name,
				payment_datetime: data.payment_datetime,
				ai_extraction: data.ai_extraction,
				created_by: current?.name || current?.username || 'system',
			});

			return ApiResponseHelper.sendResponse(res, payment, 'Payment uploaded (pending approval).', 200, warnings);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Post('/renewal')
	@SkipSubscriptionCheck()
	@ApiOperation({
		summary:
			'Submit a renewal payment — extends the current cycle on approval (no new history row). Server stamps `payment_category=renewal` and copies commercial fields (amount, days, warn-days) from the tenant snapshot, so a mid-cycle plan-price bump cannot change a tenant\'s renewal price.',
	})
	@ApiBody({ type: UploadSubscriptionPaymentDTO })
	async renewal(
		@Res() res: Response,
		@Body() data: UploadSubscriptionPaymentDTO,
		@CurrentUser() current: any
	) {
		try {
			const tenant_uuid = resolveTenantScope(current, data.tenant_uuid);
			if (!tenant_uuid) return ApiResponseHelper.sendBadRequest(res, 'tenant_uuid is required.');

			const { payment, warnings } = await this.service.uploadRenewal({
				tenant_uuid,
				subscription_plan_uuid: data.subscription_plan_uuid,
				amount_paid: data.amount_paid,
				payment_attachment_url: data.payment_attachment_url,
				payment_reference_number: data.payment_reference_number,
				payee_account_number: data.payee_account_number,
				payment_method: data.payment_method,
				payment_method_name: data.payment_method_name,
				payment_datetime: data.payment_datetime,
				ai_extraction: data.ai_extraction,
				created_by: current?.name || current?.username || 'system',
			});

			return ApiResponseHelper.sendResponse(res, payment, 'Renewal uploaded (pending approval).', 200, warnings);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Post('/record-group')
	@ApiOperation({
		summary:
			'Super-admin only. Record one off-platform payment that renews subscriptions for 1..50 tenants in one atomic transaction. Each tenant renews its own current plan at its own grandfathered price. Per-allocation subscription_end override extends the cycle; omitting it logs the payment without changing the tenant\'s expiry. All-or-nothing — on failure the response carries `blocking_tenant_uuid` + `reason` so the UI can highlight the offending row.',
	})
	@ApiBody({ type: RecordGroupPaymentDTO })
	async recordGroup(
		@Res() res: Response,
		@Body() data: RecordGroupPaymentDTO,
		@CurrentUser() current: any,
	) {
		try {
			requireAdmin(current);
			const output = await this.service.recordGroup({
				tenant_uuids: data.tenant_uuids,
				allocations: data.allocations.map((a) => ({
					tenant_uuid: a.tenant_uuid,
					amount_paid: Number(a.amount_paid),
					subscription_end: a.subscription_end,
				})),
				total_amount_paid: Number(data.total_amount_paid),
				payment_attachment_url: data.payment_attachment_url,
				payment_reference_number: data.payment_reference_number,
				payee_account_number: data.payee_account_number,
				payment_method: data.payment_method,
				payment_method_name: data.payment_method_name,
				payment_datetime: data.payment_datetime,
				ai_extraction: data.ai_extraction,
				admin_uuid: current.uuid,
				admin_name: current?.name || current?.username || 'admin',
			});
			const n = output.results.length;
			const message =
				n === 1
					? 'Payment recorded.'
					: `Payment recorded for ${n} tenants.`;
			return ApiResponseHelper.sendResponse(res, output, message, 200, output.warnings);
		} catch (error: any) {
			// If the exception body carries structured context (from recordGroup),
			// surface blocking_tenant_uuid + reason at the top level of the
			// response so the UI can highlight the right row.
			const body = error?.response && typeof error.response === 'object' ? error.response : null;
			if (body && (body.blocking_tenant_uuid !== undefined || body.reason !== undefined)) {
				return res.status(400).json({
					response: null,
					message: body.message || error?.message || 'Cannot record group payment',
					status: 400,
					blocking_tenant_uuid: body.blocking_tenant_uuid ?? null,
					reason: body.reason ?? null,
				});
			}
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Patch('/approve/:uuid')
	@ApiOperation({
		summary:
			'Approve payment (admin only). If the tenant has no active plan (or it has expired), activates immediately and updates tenants.current_* fields. If the tenant has an active plan with 5 days or fewer remaining, the new plan is queued as a "scheduled" history row that starts at the current expiry — it is auto-promoted to active by an hourly cron (or lazily on next login/approve). Rejects when the current plan has more than 5 days left, or when a scheduled subscription already exists for the tenant.',
	})
	@ApiParam({ name: 'uuid', required: true })
	@ApiBody({ type: ApproveSubscriptionPaymentDTO })
	async approve(
		@Res() res: Response,
		@Param('uuid') uuid: string,
		@Body() data: ApproveSubscriptionPaymentDTO,
		@CurrentUser() current: any
	) {
		try {
			requireAdmin(current);
			const output = await this.service.approve({
				uuid,
				approved_by_uuid: current.uuid,
				approved_by_name: current?.name || current?.username || 'admin',
				subscription_start: data.subscription_start,
				subscription_end: data.subscription_end,
			});
			const message =
				output.activation_mode === 'renewed'
					? `Renewal approved. Subscription extended to ${output.subscription_end.toISOString()}.`
					: output.activation_mode === 'immediate'
						? 'Payment approved. Subscription activated.'
						: `Payment approved. Subscription scheduled to activate on ${output.subscription_start.toISOString()}.`;
			const { warnings, ...responseBody } = output;
			return ApiResponseHelper.sendResponse(res, responseBody, message, 200, warnings);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Post('/paypal/create-order')
	@SkipSubscriptionCheck()
	@ApiOperation({
		summary:
			'Create a PayPal Order for a plan change. Returns { order_id, amount, currency }. The frontend passes order_id to the PayPal Smart Button; onApprove then calls /paypal/capture-order.',
	})
	@ApiBody({ type: CreatePaypalOrderDTO })
	async paypalCreateOrder(
		@Res() res: Response,
		@Body() data: CreatePaypalOrderDTO,
		@CurrentUser() current: any,
	) {
		try {
			const tenant_uuid = resolveTenantScope(current, data.tenant_uuid);
			if (!tenant_uuid) return ApiResponseHelper.sendBadRequest(res, 'tenant_uuid is required.');
			const out = await this.service.createPaypalOrder({
				tenant_uuid,
				subscription_plan_uuid: data.subscription_plan_uuid,
			});
			return ApiResponseHelper.sendResponse(res, out);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Post('/paypal/renewal/create-order')
	@SkipSubscriptionCheck()
	@ApiOperation({
		summary:
			'Create a PayPal Order for a renewal. The charge amount is the tenant\'s grandfathered rate (current_subscription_plan_amount), NOT the plan catalog\'s current price. On capture, the resulting payment row is stamped payment_category=renewal and the activation flow extends the current cycle.',
	})
	@ApiBody({ type: CreatePaypalOrderDTO })
	async paypalCreateRenewalOrder(
		@Res() res: Response,
		@Body() data: CreatePaypalOrderDTO,
		@CurrentUser() current: any,
	) {
		try {
			const tenant_uuid = resolveTenantScope(current, data.tenant_uuid);
			if (!tenant_uuid) return ApiResponseHelper.sendBadRequest(res, 'tenant_uuid is required.');
			const out = await this.service.createPaypalRenewalOrder({
				tenant_uuid,
				subscription_plan_uuid: data.subscription_plan_uuid,
			});
			return ApiResponseHelper.sendResponse(res, out);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Post('/paypal/capture-order')
	@SkipSubscriptionCheck()
	@ApiOperation({
		summary:
			'Capture a previously-created PayPal Order. Verifies the captured amount matches the plan price, records the payment, and auto-activates (or schedules) the subscription. Idempotent — safe to retry.',
	})
	@ApiBody({ type: CapturePaypalOrderDTO })
	async paypalCaptureOrder(
		@Res() res: Response,
		@Body() data: CapturePaypalOrderDTO,
		@CurrentUser() current: any,
	) {
		try {
			const tenant_uuid = resolveTenantScope(current, data.tenant_uuid);
			if (!tenant_uuid) return ApiResponseHelper.sendBadRequest(res, 'tenant_uuid is required.');
			const out = await this.service.capturePaypalOrder({
				tenant_uuid,
				order_id: data.order_id,
				invoked_by: current?.name || current?.username || 'user',
			});
			const message =
				out.activation_mode === 'renewed'
					? `Payment captured. Subscription extended to ${out.subscription_end?.toISOString()}.`
					: out.activation_mode === 'immediate'
						? 'Payment captured. Subscription activated.'
						: out.activation_mode === 'scheduled'
							? `Payment captured. Subscription scheduled to activate on ${out.subscription_start?.toISOString()}.`
							: 'Payment captured (already processed).';
			const { warnings, ...responseBody } = out;
			return ApiResponseHelper.sendResponse(res, responseBody, message, 200, warnings);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Patch('/reject/:uuid')
	@ApiOperation({ summary: 'Reject payment (admin only).' })
	@ApiParam({ name: 'uuid', required: true })
	@ApiBody({ type: RejectSubscriptionPaymentDTO })
	async reject(
		@Res() res: Response,
		@Param('uuid') uuid: string,
		@Body() data: RejectSubscriptionPaymentDTO,
		@CurrentUser() current: any
	) {
		try {
			requireAdmin(current);
			const { payment, warnings } = await this.service.reject({
				uuid,
				rejection_reason: data.rejection_reason,
				rejected_by_uuid: current.uuid,
				rejected_by_name: current?.name || current?.username || 'admin',
			});
			return ApiResponseHelper.sendResponse(res, payment, 'Payment rejected.', 200, warnings);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Patch('/void/:uuid')
	@ApiOperation({
		summary:
			'Void an approved payment (admin only). Book-keeping only — the tenant\'s active subscription is intentionally not rolled back. Use the tenant alter-subscription endpoint if a rollback is also needed.',
	})
	@ApiParam({ name: 'uuid', required: true })
	@ApiBody({ type: VoidSubscriptionPaymentDTO })
	async voidPayment(
		@Res() res: Response,
		@Param('uuid') uuid: string,
		@Body() data: VoidSubscriptionPaymentDTO,
		@CurrentUser() current: any
	) {
		try {
			requireAdmin(current);
			const payment = await this.service.void({
				uuid,
				void_reason: data.void_reason,
				voided_by_uuid: current.uuid,
				voided_by_name: current?.name || current?.username || 'admin',
			});
			return ApiResponseHelper.sendResponse(res, payment, 'Payment voided.');
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}
}
