import {
	BadRequestException,
	Injectable,
	Logger,
	NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { existsSync } from 'fs';
import { basename, join } from 'path';
import { randomUUID } from 'node:crypto';
import { transaction as objectionTransaction, Transaction as KnexTrx } from 'objection';

import { applyPagination, PagedResult } from '@/common/helpers/pagination.helper';
import { ApiWarning } from '@/common/helpers/response.helper';
import { MailerService, MailAttachment } from '@/common/mailer/mailer.service';
import { SubscriptionPlan } from '../subscription-plan/subscription-plan.model';
import { Tenant } from '../tenant/tenant.model';
import { TenantSubscriptionHistory } from './tenant-subscription-history.model';
import { TenantSubscriptionPayment } from './tenant-subscription-payment.model';
import { SubscriptionPaymentDashboardQueryDTO } from './dto/tenant-subscription-payment.dto';
import {
	assertPaypalConfigured,
	captureOrder,
	createOrder,
	getOrder,
	readPaypalConfig,
	readWebhookHeaders,
	verifyWebhookSignature,
	type CapturedOrder,
} from './paypal.util';

@Injectable()
export class TenantSubscriptionPaymentService {
	private readonly logger = new Logger(TenantSubscriptionPaymentService.name);

	constructor(
		private readonly mailer: MailerService,
		private readonly config: ConfigService,
	) {}

	async listDashboard(filters: SubscriptionPaymentDashboardQueryDTO): Promise<PagedResult<TenantSubscriptionPayment>> {
		const query = TenantSubscriptionPayment.query().orderBy('created_at', 'desc');

		if (filters.tenant_uuid) query.where('tenant_uuid', filters.tenant_uuid);
		if (filters.payment_status) query.where('payment_status', filters.payment_status);
		if (filters.status && filters.status.length) query.whereIn('payment_status', filters.status);

		if (filters.date_from) query.where('created_at', '>=', filters.date_from);
		if (filters.date_to) query.where('created_at', '<=', `${filters.date_to} 23:59:59`);

		if (filters.keywords) {
			const kw = `%${filters.keywords}%`;
			query.where((qb) => {
				qb.where('subscription_plan_code', 'ilike', kw)
					.orWhere('subscription_plan_name', 'ilike', kw)
					.orWhere('payment_reference_number', 'ilike', kw)
					.orWhere('payee_account_number', 'ilike', kw)
					.orWhere('payment_method_name', 'ilike', kw);
			});
		}

		return applyPagination<TenantSubscriptionPayment>(query as any, filters.page_number, filters.page_size);
	}

	async findByUuid(uuid: string): Promise<TenantSubscriptionPayment | undefined> {
		return TenantSubscriptionPayment.query().findOne({ uuid }) as unknown as TenantSubscriptionPayment | undefined;
	}

	/**
	 * Persist a new payment record. The receipt file is already stored on disk
	 * (via /api/ai-extraction/receipt); the caller passes back its public URL.
	 */
	async upload(payload: {
		tenant_uuid: string;
		subscription_plan_uuid: string;
		amount_paid: number;
		payment_attachment_url?: string;
		payment_reference_number?: string;
		payee_account_number?: string;
		payment_method?: string;
		payment_method_name?: string;
		payment_datetime?: string;
		ai_extraction?: any;
		created_by: string;
	}): Promise<{ payment: TenantSubscriptionPayment; warnings: ApiWarning[] }> {
		const plan = (await SubscriptionPlan.query().findOne({ uuid: payload.subscription_plan_uuid })) as
			| SubscriptionPlan
			| undefined;
		if (!plan) throw new BadRequestException('Subscription plan not found.');

		// One pending payment at a time — admin must approve / reject / void
		// the existing pending row before the tenant can submit another.
		const pending = await TenantSubscriptionPayment.query().findOne({
			tenant_uuid: payload.tenant_uuid,
			payment_status: 'pending',
		});
		if (pending) {
			throw new BadRequestException(
				'You already have a pending payment awaiting review. Contact platform to void it before submitting another.',
			);
		}

		const created = (await TenantSubscriptionPayment.query().insertAndFetch({
			tenant_uuid: payload.tenant_uuid,
			subscription_plan_uuid: plan.uuid,
			subscription_plan_code: plan.code,
			subscription_plan_name: plan.name,
			subscription_days: plan.days_duration,
			subscription_plan_amount: plan.price,
			amount_paid: payload.amount_paid,
			payment_status: 'pending',
			payment_category: 'change',
			payment_reference_number: payload.payment_reference_number ?? null,
			payee_account_number: payload.payee_account_number ?? null,
			payment_method: payload.payment_method ?? null,
			payment_method_name: payload.payment_method_name ?? null,
			payment_datetime: payload.payment_datetime ?? null,
			payment_attachment_file: payload.payment_attachment_url ?? null,
			ai_extraction: payload.ai_extraction ?? null,
			created_by: payload.created_by,
		} as any)) as unknown as TenantSubscriptionPayment;

		// Synchronously decide "send or skip" so the response can carry an
		// accurate warning when the store has no contact email.
		const tenant = (await Tenant.query().findOne({ uuid: created.tenant_uuid })) as
			| Tenant
			| undefined;
		const warnings: ApiWarning[] = [];
		if (!tenant?.email_address) {
			warnings.push(this.noContactEmailWarning('submitted', created.tenant_uuid));
		} else {
			// Best-effort background send. Failure logs but doesn't affect the response.
			void this.notifyPaymentSubmitted(created, plan, tenant).catch((err: any) => {
				this.logger.error(
					`payment-submitted email failed for payment=${created.uuid}: ${err?.message}`,
					err?.stack,
				);
			});
		}

		return { payment: created, warnings };
	}

	/**
	 * Persist a renewal payment. PRICE is grandfathered from the tenant
	 * snapshot (`current_subscription_plan_amount`) so a mid-cycle plan-price
	 * bump can't silently change what a tenant pays. DURATION and WARN-DAYS
	 * come from the current plan catalog, so an admin tuning those fields is
	 * honored on the next renewal. Labels (code/name) follow the catalog.
	 *
	 * Validations:
	 *  - Tenant must have a current plan.
	 *  - Submitted plan uuid must match the tenant's current plan.
	 *  - Tenant must have no scheduled cycle queued (frontend already blocks
	 *    this; backend enforces it too so the two agree).
	 *  - Tenant must have no other pending payment awaiting review.
	 */
	async uploadRenewal(payload: {
		tenant_uuid: string;
		subscription_plan_uuid: string;
		amount_paid: number;
		payment_attachment_url?: string;
		payment_reference_number?: string;
		payee_account_number?: string;
		payment_method?: string;
		payment_method_name?: string;
		payment_datetime?: string;
		ai_extraction?: any;
		created_by: string;
	}): Promise<{ payment: TenantSubscriptionPayment; warnings: ApiWarning[] }> {
		const tenant = (await Tenant.query().findOne({ uuid: payload.tenant_uuid })) as
			| Tenant
			| undefined;
		if (!tenant) throw new NotFoundException('Tenant not found.');

		if (!tenant.current_subscription_plan_uuid) {
			throw new BadRequestException(
				'Tenant has no current plan to renew. Submit a plan-change payment instead.',
			);
		}
		if (tenant.current_subscription_plan_uuid !== payload.subscription_plan_uuid) {
			throw new BadRequestException("Renewal payment must reference the tenant's current plan.");
		}

		const existingScheduled = await TenantSubscriptionHistory.query().findOne({
			tenant_uuid: payload.tenant_uuid,
			status: 'scheduled',
		});
		if (existingScheduled) {
			throw new BadRequestException(
				'A scheduled subscription is already queued; renewals are disabled while that cycle is pending.',
			);
		}

		// One pending payment at a time — admin must approve / reject / void
		// the existing pending row before the tenant can submit another.
		const existingPending = await TenantSubscriptionPayment.query().findOne({
			tenant_uuid: payload.tenant_uuid,
			payment_status: 'pending',
		});
		if (existingPending) {
			throw new BadRequestException(
				'You already have a pending payment awaiting review. Contact platform to void it before submitting another.',
			);
		}

		const plan = (await SubscriptionPlan.query().findOne({ uuid: payload.subscription_plan_uuid })) as
			| SubscriptionPlan
			| undefined;
		if (!plan) throw new BadRequestException('Subscription plan not found.');

		// Grandfathered PRICE only — amount comes from the tenant snapshot.
		// Days and labels come from the current plan catalog, so an admin tuning
		// a plan's duration (e.g. 30 → 45 days) is honored for renewals.
		const grandfatheredAmount = Number(tenant.current_subscription_plan_amount) || 0;
		const catalogDays = Number(plan.days_duration) || 0;
		if (!(catalogDays > 0)) {
			throw new BadRequestException(
				'Plan has no duration configured; cannot renew.',
			);
		}

		const created = (await TenantSubscriptionPayment.query().insertAndFetch({
			tenant_uuid: payload.tenant_uuid,
			subscription_plan_uuid: plan.uuid,
			subscription_plan_code: plan.code,           // label from catalog
			subscription_plan_name: plan.name,           // label from catalog
			subscription_days: catalogDays,              // from catalog (not tenant snapshot)
			subscription_plan_amount: grandfatheredAmount, // from tenant snapshot (grandfathered)
			amount_paid: payload.amount_paid,
			payment_status: 'pending',
			payment_category: 'renewal',
			payment_reference_number: payload.payment_reference_number ?? null,
			payee_account_number: payload.payee_account_number ?? null,
			payment_method: payload.payment_method ?? null,
			payment_method_name: payload.payment_method_name ?? null,
			payment_datetime: payload.payment_datetime ?? null,
			payment_attachment_file: payload.payment_attachment_url ?? null,
			ai_extraction: payload.ai_extraction ?? null,
			created_by: payload.created_by,
		} as any)) as unknown as TenantSubscriptionPayment;

		const warnings: ApiWarning[] = [];
		if (!tenant.email_address) {
			warnings.push(this.noContactEmailWarning('submitted', created.tenant_uuid));
		} else {
			void this.notifyPaymentSubmitted(created, plan, tenant).catch((err: any) => {
				this.logger.error(
					`payment-submitted email failed for payment=${created.uuid}: ${err?.message}`,
					err?.stack,
				);
			});
		}

		return { payment: created, warnings };
	}

	/**
	 * Record a single off-platform payment that renews subscriptions for 1..50
	 * tenants in one atomic transaction. Each tenant renews its OWN current
	 * plan at its OWN grandfathered price.
	 *
	 * Per allocation:
	 *   - With `subscription_end`: full renewal — extends tenant expiry to the
	 *     override date and writes a history row (reuses applyApprovedPayment's
	 *     renewal branch with the A4 end-date override).
	 *   - Without `subscription_end`: bookkeeping-only — payment row is marked
	 *     approved, but tenant expiry and history are untouched. Used when the
	 *     admin just wants to log a payment without changing the cycle.
	 *
	 * All-or-nothing: any failure rolls back the whole group. Emails are
	 * suppressed during the transaction and fired best-effort after commit.
	 */
	async recordGroup(payload: {
		tenant_uuids: string[];
		allocations: Array<{
			tenant_uuid: string;
			amount_paid: number;
			subscription_end?: string;
		}>;
		total_amount_paid: number;
		payment_attachment_url?: string;
		payment_reference_number?: string;
		payee_account_number?: string;
		payment_method?: string;
		payment_method_name?: string;
		payment_datetime?: string;
		ai_extraction?: any;
		admin_uuid: string;
		admin_name: string;
	}): Promise<{
		payment_group_uuid: string;
		results: Array<{
			tenant_uuid: string;
			payment: TenantSubscriptionPayment;
			activation_mode: 'renewed' | 'logged';
			subscription_start: Date;
			subscription_end: Date;
		}>;
		warnings: ApiWarning[];
	}> {
		// --- Pre-transaction validation (fast fails, no DB writes) ----------
		const n = payload.tenant_uuids.length;
		if (n < 1 || n > 50) {
			throw new BadRequestException({
				message: 'tenant_uuids length must be between 1 and 50.',
				reason: 'group_too_large',
				blocking_tenant_uuid: null,
			});
		}
		const uniqueTenants = new Set(payload.tenant_uuids);
		if (uniqueTenants.size !== n) {
			throw new BadRequestException({
				message: 'tenant_uuids contains duplicates.',
				reason: 'tenant_duplicate',
				blocking_tenant_uuid: null,
			});
		}
		if (payload.allocations.length !== n) {
			throw new BadRequestException({
				message: 'allocations must include exactly one entry per tenant.',
				reason: 'allocation_mismatch',
				blocking_tenant_uuid: null,
			});
		}
		const allocByTenant = new Map<string, (typeof payload.allocations)[number]>();
		for (const alloc of payload.allocations) {
			if (!uniqueTenants.has(alloc.tenant_uuid)) {
				throw new BadRequestException({
					message: `Allocation references tenant_uuid=${alloc.tenant_uuid} that is not in tenant_uuids.`,
					reason: 'allocation_mismatch',
					blocking_tenant_uuid: alloc.tenant_uuid,
				});
			}
			if (allocByTenant.has(alloc.tenant_uuid)) {
				throw new BadRequestException({
					message: `Allocation for tenant_uuid=${alloc.tenant_uuid} appears more than once.`,
					reason: 'allocation_mismatch',
					blocking_tenant_uuid: alloc.tenant_uuid,
				});
			}
			allocByTenant.set(alloc.tenant_uuid, alloc);
		}
		const sumCents = payload.allocations.reduce(
			(acc, a) => acc + Math.round(Number(a.amount_paid) * 100), 0,
		);
		const totalCents = Math.round(Number(payload.total_amount_paid) * 100);
		if (Math.abs(sumCents - totalCents) > 1) {
			throw new BadRequestException({
				message: `Allocations sum (${(sumCents / 100).toFixed(2)}) does not equal total_amount_paid (${(totalCents / 100).toFixed(2)}).`,
				reason: 'allocation_mismatch',
				blocking_tenant_uuid: null,
			});
		}

		// --- Transactional work ---------------------------------------------
		const emailJobs: Array<() => Promise<void>> = [];
		const warnings: ApiWarning[] = [];

		const outcome = await objectionTransaction(TenantSubscriptionPayment.knex(), async (trx) => {
			const tenants = await Tenant.query(trx).whereIn('uuid', payload.tenant_uuids);
			if (tenants.length !== n) {
				const found = new Set(tenants.map((t: any) => t.uuid));
				const missing = payload.tenant_uuids.find((u) => !found.has(u));
				throw new BadRequestException({
					message: `Tenant not found: ${missing}.`,
					reason: 'tenant_not_found',
					blocking_tenant_uuid: missing || null,
				});
			}
			const inactive = tenants.find((t: any) => t.status && t.status !== 'active');
			if (inactive) {
				throw new BadRequestException({
					message: `Tenant ${inactive.uuid} is not active (status=${inactive.status}).`,
					reason: 'tenant_not_active',
					blocking_tenant_uuid: inactive.uuid,
				});
			}
			const noPlan = tenants.find((t: any) => !t.current_subscription_plan_uuid);
			if (noPlan) {
				throw new BadRequestException({
					message: `Tenant ${noPlan.uuid} has no current subscription plan to renew.`,
					reason: 'tenant_no_current_plan',
					blocking_tenant_uuid: noPlan.uuid,
				});
			}

			// Resolve each tenant's plan — all in one query.
			const planUuids = Array.from(new Set(tenants.map((t: any) => t.current_subscription_plan_uuid as string)));
			const plans = await SubscriptionPlan.query(trx).whereIn('uuid', planUuids);
			const planByUuid = new Map<string, SubscriptionPlan>();
			for (const p of plans) planByUuid.set((p as any).uuid, p as SubscriptionPlan);

			const tenantByUuid = new Map<string, Tenant>();
			for (const t of tenants as Tenant[]) tenantByUuid.set((t as any).uuid, t);

			for (const t of tenants as Tenant[]) {
				const p = planByUuid.get(t.current_subscription_plan_uuid as string);
				if (!p || p.status !== 'active' || !(Number((p as any).days_duration) > 0)) {
					throw new BadRequestException({
						message: `Tenant ${t.uuid}'s current plan is not active or has no duration.`,
						reason: 'plan_not_active',
						blocking_tenant_uuid: t.uuid,
					});
				}
			}

			const pendings = await TenantSubscriptionPayment.query(trx)
				.whereIn('tenant_uuid', payload.tenant_uuids)
				.andWhere('payment_status', 'pending');
			if (pendings.length) {
				const blocker = pendings[0] as any;
				throw new BadRequestException({
					message: `Tenant ${blocker.tenant_uuid} already has a pending payment awaiting review.`,
					reason: 'pending_payment_exists',
					blocking_tenant_uuid: blocker.tenant_uuid,
				});
			}

			const group_uuid = randomUUID();
			const results: Array<{
				tenant_uuid: string;
				payment: TenantSubscriptionPayment;
				activation_mode: 'renewed' | 'logged';
				subscription_start: Date;
				subscription_end: Date;
			}> = [];

			for (const tenant_uuid of payload.tenant_uuids) {
				const alloc = allocByTenant.get(tenant_uuid)!;
				const tenant = tenantByUuid.get(tenant_uuid) as Tenant;
				const plan = planByUuid.get(tenant.current_subscription_plan_uuid as string) as SubscriptionPlan;

				const grandfathered = Number((tenant as any).current_subscription_plan_amount) || 0;

				const row = (await TenantSubscriptionPayment.query(trx).insertAndFetch({
					tenant_uuid,
					subscription_plan_uuid: plan.uuid,
					subscription_plan_code: plan.code,
					subscription_plan_name: plan.name,
					subscription_days: plan.days_duration,
					subscription_plan_amount: grandfathered,
					amount_paid: alloc.amount_paid,
					payment_status: 'pending',
					payment_category: 'renewal',
					payment_reference_number: payload.payment_reference_number ?? null,
					payee_account_number: payload.payee_account_number ?? null,
					payment_method: payload.payment_method ?? null,
					payment_method_name: payload.payment_method_name ?? null,
					payment_datetime: payload.payment_datetime ?? null,
					payment_attachment_file: payload.payment_attachment_url ?? null,
					ai_extraction: payload.ai_extraction ?? null,
					payment_group_uuid: group_uuid,
					created_by: payload.admin_name,
				} as any)) as unknown as TenantSubscriptionPayment;

				if (alloc.subscription_end) {
					// Full renewal via applyApprovedPayment with A4 end-date override.
					let activation;
					try {
						activation = await this.applyApprovedPayment(trx, row, {
							approved_by_uuid: payload.admin_uuid,
							approved_by_name: payload.admin_name,
							subscription_end: alloc.subscription_end,
							suppress_email: true,
						});
					} catch (err: any) {
						const innerMsg = String(err?.response?.message || err?.message || '');
						let reason: string = 'plan_blocked';
						if (/must be after/i.test(innerMsg)) reason = 'override_invalid';
						throw new BadRequestException({
							message: `Could not activate payment for tenant ${tenant_uuid}: ${innerMsg}`,
							reason,
							blocking_tenant_uuid: tenant_uuid,
						});
					}

					results.push({
						tenant_uuid,
						payment: activation.payment,
						activation_mode: 'renewed',
						subscription_start: activation.subscription_start,
						subscription_end: activation.subscription_end,
					});
					for (const w of activation.warnings) warnings.push(w);

					if (tenant.email_address) {
						const cachedTenant = tenant;
						const cachedPlan = plan;
						const cachedPayment = activation.payment;
						const cachedStart = activation.subscription_start;
						const cachedEnd = activation.subscription_end;
						const cachedAdmin = payload.admin_name;
						emailJobs.push(async () => {
							await this.notifyPaymentApproved(
								cachedPayment, cachedTenant, cachedPlan,
								'renewed', cachedStart, cachedEnd, cachedAdmin,
							);
						});
					}
				} else {
					// Bookkeeping-only — approve the row in place, no activation.
					const approvedPayment = (await TenantSubscriptionPayment.query(trx).patchAndFetchById(row.uuid, {
						payment_status: 'approved',
						payment_approved_by_uuid: payload.admin_uuid,
						payment_approved_by_name: payload.admin_name,
						payment_approved_datetime: new Date(),
						updated_by: payload.admin_name,
					} as any)) as unknown as TenantSubscriptionPayment;

					const now = new Date();
					const curExpiry = tenant.current_subscription_expiry
						? new Date(String(tenant.current_subscription_expiry).replace(' ', 'T'))
						: null;
					const baseMs = (curExpiry && curExpiry.getTime() > now.getTime())
						? curExpiry.getTime() : now.getTime();
					const implicitStart = new Date(baseMs);
					const implicitEnd = new Date(baseMs);
					implicitEnd.setDate(implicitEnd.getDate() + Number(plan.days_duration));

					results.push({
						tenant_uuid,
						payment: approvedPayment,
						activation_mode: 'logged',
						subscription_start: implicitStart,
						subscription_end: implicitEnd,
					});

					if (!tenant.email_address) {
						warnings.push(this.noContactEmailWarning('approved', tenant.uuid));
					}
				}
			}

			return { group_uuid, results };
		});

		// --- Post-commit email fan-out (best-effort) -------------------------
		for (const job of emailJobs) {
			job().catch((err: any) => {
				this.logger.error(
					`record-group: approval email failed: ${err?.message}`,
					err?.stack,
				);
			});
		}

		return {
			payment_group_uuid: outcome.group_uuid,
			results: outcome.results,
			warnings,
		};
	}

	private async notifyPaymentSubmitted(
		payment: TenantSubscriptionPayment,
		plan: SubscriptionPlan,
		tenant: Tenant,
	): Promise<void> {
		const to = tenant.email_address;
		if (!to) return; // upload() already recorded a warning in this case

		const fmtAmount = (n: number | null | undefined) => {
			if (n == null) return '—';
			return `${tenant.currency || 'PHP'} ${Number(n).toFixed(2)}`;
		};

		const attachments = this.buildReceiptAttachments(payment.payment_attachment_file || null);
		const hasAttachment = attachments.length > 0;

		await this.mailer.sendTemplate(
			to,
			'payment-submitted',
			{
				owner_name: tenant.owner_name || tenant.display_name || 'there',
				store_name: tenant.display_name,
				plan_name: plan.name,
				amount_paid: fmtAmount(payment.amount_paid ?? null),
				payment_method_name: payment.payment_method_name || payment.payment_method || null,
				payment_reference_number: payment.payment_reference_number || null,
				payment_datetime: payment.payment_datetime
					? new Date(payment.payment_datetime).toISOString()
					: null,
				submitted_at: new Date().toISOString(),
				receipt_attached: hasAttachment,
			},
			{ attachments, fromName: 'MyLab' },
		);
	}

	/**
	 * Turn the stored "/public/uploads/..." URL back into an absolute disk
	 * path and hand it to nodemailer as an attachment. Silently drops the
	 * attachment if the file is missing or the path escapes /public/.
	 */
	private buildReceiptAttachments(publicPathOrUrl: string | null): MailAttachment[] {
		if (!publicPathOrUrl) return [];
		try {
			const stripped = publicPathOrUrl.replace(/^\/?public\//, '');
			if (!stripped || stripped.includes('..')) return [];
			const abs = join(process.cwd(), 'public', stripped);
			if (!existsSync(abs)) {
				this.logger.warn(`Receipt file missing on disk: ${abs}`);
				return [];
			}
			return [{ filename: basename(abs), path: abs }];
		} catch (err: any) {
			this.logger.warn(`Could not build receipt attachment: ${err?.message}`);
			return [];
		}
	}

	/**
	 * Approve → mark payment approved, then either activate the plan immediately
	 * (no active plan / current one expired) or schedule it to activate when the
	 * current plan expires (current plan has <= 5 days remaining). Reject when
	 * the current plan still has more than 5 days left.
	 */
	async approve(params: {
		uuid: string;
		approved_by_uuid: string;
		approved_by_name: string;
		subscription_start?: string;
		subscription_end?: string;
	}): Promise<{
		payment: TenantSubscriptionPayment;
		activation_mode: 'immediate' | 'scheduled' | 'renewed';
		subscription_start: Date;
		subscription_end: Date;
		warnings: ApiWarning[];
	}> {
		return objectionTransaction(TenantSubscriptionPayment.knex(), async (trx) => {
			const payment = (await TenantSubscriptionPayment.query(trx).findOne({ uuid: params.uuid })) as
				| TenantSubscriptionPayment
				| undefined;
			if (!payment) throw new NotFoundException('Payment not found.');
			if (payment.payment_status !== 'pending') {
				throw new BadRequestException(`Payment already ${payment.payment_status}.`);
			}
			return this.applyApprovedPayment(trx, payment, {
				approved_by_uuid: params.approved_by_uuid,
				approved_by_name: params.approved_by_name,
				subscription_start: params.subscription_start,
				subscription_end: params.subscription_end,
			});
		});
	}

	/**
	 * Shared activation core, used by admin-approve and PayPal-capture.
	 * Assumes: the payment row exists, its status is 'pending', and the caller
	 * holds a transaction. Runs the three-rule flow (immediate / schedule /
	 * reject) and marks the payment 'approved'. Sends the tenant email
	 * best-effort. Returns the same shape as approve().
	 */
	private async applyApprovedPayment(
		trx: KnexTrx,
		payment: TenantSubscriptionPayment,
		by: {
			approved_by_uuid: string | null;
			approved_by_name: string;
			subscription_start?: string;
			subscription_end?: string;
			suppress_email?: boolean;
		},
	): Promise<{
		payment: TenantSubscriptionPayment;
		activation_mode: 'immediate' | 'scheduled' | 'renewed';
		subscription_start: Date;
		subscription_end: Date;
		warnings: ApiWarning[];
	}> {
		// Lazy-promote any due scheduled row so Rule 1/2/3 sees the current true state.
		await this.promoteScheduledForTenant(trx, payment.tenant_uuid);

		const tenant = (await Tenant.query(trx).findOne({ uuid: payment.tenant_uuid })) as Tenant | undefined;
		if (!tenant) throw new NotFoundException('Tenant not found.');

		const plan = (await SubscriptionPlan.query(trx).findOne({ uuid: payment.subscription_plan_uuid })) as
			| SubscriptionPlan
			| undefined;
		const warning_days = Number(plan?.days_warning_for_near_expiry ?? 7);

		const now = new Date();
		const currentExpiry = tenant.current_subscription_expiry
			? new Date(tenant.current_subscription_expiry)
			: null;
		const hasActivePlan = !!currentExpiry && currentExpiry > now;
		const daysToExpiry = hasActivePlan
			? Math.ceil((currentExpiry!.getTime() - now.getTime()) / 86_400_000)
			: 0;

		const hasOverride = !!(by.subscription_start || by.subscription_end);

		// ─── Renewal branch ──────────────────────────────────────────────
		// Extend expiry by payment.subscription_days (which was stamped from
		// the plan catalog's days_duration at upload time — price is the only
		// grandfathered field, not duration). The tenant's `plan_amount` and
		// `days` snapshot fields stay frozen; `expiry` moves; `warning_days`
		// refreshes from the catalog (UX nudge, not a commercial term). The
		// active history row is updated in place. No new history row.
		if (payment.payment_category === 'renewal') {
			if (!tenant.current_subscription_plan_uuid
				|| tenant.current_subscription_plan_uuid !== payment.subscription_plan_uuid) {
				throw new BadRequestException('Current plan no longer matches the renewal payment.');
			}
			// Renewals accept an end-date override but not a start-date override.
			// The start is implicit (max(now, current_expiry)); the end can be
			// nudged by an admin to align cycles across multiple tenants.
			if (by.subscription_start) {
				throw new BadRequestException('Renewal approvals do not accept subscription_start overrides.');
			}

			const extendDays = Number(payment.subscription_days);
			const baseMs = (currentExpiry && currentExpiry.getTime() > now.getTime())
				? currentExpiry.getTime()
				: now.getTime();
			let renewedEnd: Date;
			if (by.subscription_end) {
				// Admin override: use the specified end date directly. Must be
				// strictly after the implicit start (today or current expiry).
				renewedEnd = new Date(by.subscription_end);
				if (!(renewedEnd.getTime() > baseMs)) {
					throw new BadRequestException(
						'Renewal subscription_end override must be after the current expiry (or today if already expired).',
					);
				}
			} else {
				renewedEnd = new Date(baseMs);
				renewedEnd.setDate(renewedEnd.getDate() + extendDays);
			}

			// Tenant: extend expiry + refresh warn-days from the catalog.
			// `current_subscription_plan_amount` stays frozen (grandfathered
			// price). `current_subscription_days` also stays — "the cycle length
			// the tenant originally agreed to" — but `warning_days` is a UX
			// nudge, so we honor the admin's latest catalog value each renewal.
			await Tenant.query(trx).patch({
				current_subscription_expiry: renewedEnd,
				current_subscription_expiry_warning_days: warning_days,
			} as any).where({ uuid: payment.tenant_uuid });

			// History row: if an active row exists, extend it in place. If not
			// (expired tenant re-activating), INSERT a fresh active row starting
			// now. Rewriting an ended historical row would overwrite its real
			// subscription_end and confuse the audit trail — especially if the
			// tenant previously left and returned to the same plan.
			let effectiveStart: Date;
			const active = (await TenantSubscriptionHistory.query(trx)
				.findOne({ tenant_uuid: payment.tenant_uuid, status: 'active' })) as
				| TenantSubscriptionHistory
				| undefined;
			if (active) {
				effectiveStart = new Date(active.subscription_start as any);
				// When admin overrides the end date, the real added days may differ
				// from plan.days_duration. Compute the actual delta from the previous
				// subscription_end to the new one.
				const prevEndMs = active.subscription_end
					? new Date(active.subscription_end as any).getTime()
					: baseMs;
				const actualAdded = Math.max(
					0,
					Math.round((renewedEnd.getTime() - prevEndMs) / 86_400_000),
				);
				await TenantSubscriptionHistory.query(trx).patch({
					subscription_end: renewedEnd,
					subscription_days: (Number(active.subscription_days) || 0) + actualAdded,
				} as any).where({ uuid: (active as any).uuid });
			} else {
				effectiveStart = now;
				await TenantSubscriptionHistory.query(trx).insert({
					tenant_uuid: payment.tenant_uuid,
					subscription_plan_uuid: payment.subscription_plan_uuid,
					subscription_plan_code: payment.subscription_plan_code,
					subscription_plan_name: payment.subscription_plan_name,
					subscription_start: now,
					subscription_end: renewedEnd,
					subscription_days: Math.max(
						0,
						Math.round((renewedEnd.getTime() - now.getTime()) / 86_400_000),
					),
					expiry_warning_days: warning_days,
					subscription_plan_amount: payment.subscription_plan_amount,
					status: 'active',
					activated_by_payment_uuid: payment.uuid,
					created_by: by.approved_by_name,
				} as any);
			}

			const renewedPayment = (await TenantSubscriptionPayment.query(trx).patchAndFetchById(payment.uuid, {
				payment_status: 'approved',
				payment_approved_by_uuid: by.approved_by_uuid,
				payment_approved_by_name: by.approved_by_name,
				payment_approved_datetime: new Date(),
				updated_by: by.approved_by_name,
			} as any)) as unknown as TenantSubscriptionPayment;

			const renewedWarnings: ApiWarning[] = [];
			if (!tenant.email_address) {
				renewedWarnings.push(this.noContactEmailWarning('approved', tenant.uuid));
			} else if (plan && !by.suppress_email) {
				void this.notifyPaymentApproved(renewedPayment, tenant, plan, 'renewed', effectiveStart, renewedEnd, by.approved_by_name)
					.catch((err: any) => {
						this.logger.error(
							`payment-approved email failed for payment=${renewedPayment.uuid}: ${err?.message}`,
							err?.stack,
						);
					});
			}

			return {
				payment: renewedPayment,
				activation_mode: 'renewed',
				subscription_start: effectiveStart,
				subscription_end: renewedEnd,
				warnings: renewedWarnings,
			};
		}

		let activation_mode: 'immediate' | 'scheduled';
		let start: Date;
		let end: Date;
		let effective_days: number;

		if (hasOverride) {
			// Admin-override path: explicit start and/or end. Bypasses the 3-rule
			// block entirely — admin has taken manual control.
			start = by.subscription_start
				? new Date(by.subscription_start)
				: (hasActivePlan ? new Date(currentExpiry!) : now);
			if (by.subscription_end) {
				end = new Date(by.subscription_end);
			} else {
				end = new Date(start);
				end.setDate(end.getDate() + Number(payment.subscription_days));
			}
			if (!(end.getTime() > start.getTime())) {
				throw new BadRequestException('Subscription end must be after subscription start.');
			}
			effective_days = Math.round((end.getTime() - start.getTime()) / 86_400_000);
			activation_mode = start.getTime() > now.getTime() ? 'scheduled' : 'immediate';

			if (activation_mode === 'scheduled') {
				const existingScheduled = await TenantSubscriptionHistory.query(trx)
					.findOne({ tenant_uuid: payment.tenant_uuid, status: 'scheduled' });
				if (existingScheduled) {
					throw new BadRequestException('A scheduled subscription already exists for this tenant.');
				}
				await TenantSubscriptionHistory.query(trx).insert({
					tenant_uuid: payment.tenant_uuid,
					subscription_plan_uuid: payment.subscription_plan_uuid,
					subscription_plan_code: payment.subscription_plan_code,
					subscription_plan_name: payment.subscription_plan_name,
					subscription_start: start,
					subscription_end: end,
					subscription_days: effective_days,
					expiry_warning_days: warning_days,
					subscription_plan_amount: payment.subscription_plan_amount,
					status: 'scheduled',
					activated_by_payment_uuid: payment.uuid,
					created_by: by.approved_by_name,
				} as any);
			} else {
				await this.expireOpenHistoryRows(trx, payment.tenant_uuid);
				await TenantSubscriptionHistory.query(trx).insert({
					tenant_uuid: payment.tenant_uuid,
					subscription_plan_uuid: payment.subscription_plan_uuid,
					subscription_plan_code: payment.subscription_plan_code,
					subscription_plan_name: payment.subscription_plan_name,
					subscription_start: start,
					subscription_end: end,
					subscription_days: effective_days,
					expiry_warning_days: warning_days,
					subscription_plan_amount: payment.subscription_plan_amount,
					status: 'active',
					activated_by_payment_uuid: payment.uuid,
					created_by: by.approved_by_name,
				} as any);
				await Tenant.query(trx).patch({
					current_subscription_plan_uuid: payment.subscription_plan_uuid,
					current_subscription_days: effective_days,
					current_subscription_start: start,
					current_subscription_expiry: end,
					current_subscription_expiry_warning_days: warning_days,
					current_subscription_plan_amount: payment.subscription_plan_amount,
				} as any).where({ uuid: payment.tenant_uuid });
			}
		} else if (!hasActivePlan) {
			activation_mode = 'immediate';
			start = now;
			end = new Date(start);
			end.setDate(end.getDate() + Number(payment.subscription_days));

			await this.expireOpenHistoryRows(trx, payment.tenant_uuid);

			await TenantSubscriptionHistory.query(trx).insert({
				tenant_uuid: payment.tenant_uuid,
				subscription_plan_uuid: payment.subscription_plan_uuid,
				subscription_plan_code: payment.subscription_plan_code,
				subscription_plan_name: payment.subscription_plan_name,
				subscription_start: start,
				subscription_end: end,
				subscription_days: payment.subscription_days,
				expiry_warning_days: warning_days,
				subscription_plan_amount: payment.subscription_plan_amount,
				status: 'active',
				activated_by_payment_uuid: payment.uuid,
				created_by: by.approved_by_name,
			} as any);

			await Tenant.query(trx).patch({
				current_subscription_plan_uuid: payment.subscription_plan_uuid,
				current_subscription_days: payment.subscription_days,
				current_subscription_start: start,
				current_subscription_expiry: end,
				current_subscription_expiry_warning_days: warning_days,
				current_subscription_plan_amount: payment.subscription_plan_amount,
			} as any).where({ uuid: payment.tenant_uuid });
		} else if (daysToExpiry <= 5) {
			const existingScheduled = await TenantSubscriptionHistory.query(trx)
				.findOne({ tenant_uuid: payment.tenant_uuid, status: 'scheduled' });
			if (existingScheduled) {
				throw new BadRequestException('A scheduled subscription already exists for this tenant.');
			}

			activation_mode = 'scheduled';
			start = new Date(currentExpiry!);
			end = new Date(start);
			end.setDate(end.getDate() + Number(payment.subscription_days));

			await TenantSubscriptionHistory.query(trx).insert({
				tenant_uuid: payment.tenant_uuid,
				subscription_plan_uuid: payment.subscription_plan_uuid,
				subscription_plan_code: payment.subscription_plan_code,
				subscription_plan_name: payment.subscription_plan_name,
				subscription_start: start,
				subscription_end: end,
				subscription_days: payment.subscription_days,
				expiry_warning_days: warning_days,
				subscription_plan_amount: payment.subscription_plan_amount,
				status: 'scheduled',
				activated_by_payment_uuid: payment.uuid,
				created_by: by.approved_by_name,
			} as any);
		} else {
			throw new BadRequestException(
				`Current plan still has ${daysToExpiry} days remaining; can only approve within 5 days of expiry.`,
			);
		}

		const updatedPayment = (await TenantSubscriptionPayment.query(trx).patchAndFetchById(payment.uuid, {
			payment_status: 'approved',
			payment_approved_by_uuid: by.approved_by_uuid,
			payment_approved_by_name: by.approved_by_name,
			payment_approved_datetime: new Date(),
			updated_by: by.approved_by_name,
		} as any)) as unknown as TenantSubscriptionPayment;

		const warnings: ApiWarning[] = [];
		if (!tenant.email_address) {
			warnings.push(this.noContactEmailWarning('approved', tenant.uuid));
		} else if (!by.suppress_email) {
			void this.notifyPaymentApproved(updatedPayment, tenant, plan, activation_mode, start, end, by.approved_by_name)
				.catch((err: any) => {
					this.logger.error(
						`payment-approved email failed for payment=${updatedPayment.uuid}: ${err?.message}`,
						err?.stack,
					);
				});
		}

		return { payment: updatedPayment, activation_mode, subscription_start: start, subscription_end: end, warnings };
	}

	async reject(params: {
		uuid: string;
		rejection_reason: string;
		rejected_by_uuid: string;
		rejected_by_name: string;
	}): Promise<{ payment: TenantSubscriptionPayment; warnings: ApiWarning[] }> {
		const payment = await this.findByUuid(params.uuid);
		if (!payment) throw new NotFoundException('Payment not found.');
		if (payment.payment_status !== 'pending') {
			throw new BadRequestException(`Payment already ${payment.payment_status}.`);
		}
		const updated = (await TenantSubscriptionPayment.query().patchAndFetchById(params.uuid, {
			payment_status: 'rejected',
			payment_rejected_by_uuid: params.rejected_by_uuid,
			payment_rejected_by_name: params.rejected_by_name,
			payment_rejected_datetime: new Date(),
			rejection_reason: params.rejection_reason,
			updated_by: params.rejected_by_name,
		} as any)) as unknown as TenantSubscriptionPayment;

		const tenant = (await Tenant.query().findOne({ uuid: updated.tenant_uuid })) as Tenant | undefined;
		const warnings: ApiWarning[] = [];
		if (!tenant?.email_address) {
			warnings.push(this.noContactEmailWarning('rejected', updated.tenant_uuid));
		} else {
			void this.notifyPaymentRejected(updated, tenant, params.rejection_reason, params.rejected_by_name).catch((err: any) => {
				this.logger.error(
					`payment-rejected email failed for payment=${updated.uuid}: ${err?.message}`,
					err?.stack,
				);
			});
		}

		return { payment: updated, warnings };
	}

	/**
	 * Void an approved payment. Book-keeping only — the tenant's
	 * current_subscription_* fields are intentionally left untouched. Admins
	 * who want to roll the subscription back do so via the tenant
	 * "alter-subscription" endpoint (surfaced on the Record Payment modal as
	 * the "Adjust current expiry" override).
	 */
	async void(params: {
		uuid: string;
		void_reason: string;
		voided_by_uuid: string;
		voided_by_name: string;
	}): Promise<TenantSubscriptionPayment> {
		const payment = await this.findByUuid(params.uuid);
		if (!payment) throw new NotFoundException('Payment not found.');
		if (payment.payment_status !== 'approved') {
			throw new BadRequestException(
				`Only approved payments can be voided. This payment is ${payment.payment_status}.`,
			);
		}
		const updated = (await TenantSubscriptionPayment.query().patchAndFetchById(params.uuid, {
			payment_status: 'voided',
			payment_voided_by_uuid: params.voided_by_uuid,
			payment_voided_by_name: params.voided_by_name,
			payment_voided_datetime: new Date(),
			void_reason: params.void_reason,
			updated_by: params.voided_by_name,
		} as any)) as unknown as TenantSubscriptionPayment;
		return updated;
	}

	/** Shared warning payload for the "tenant has no contact email" case. */
	private noContactEmailWarning(
		event: 'submitted' | 'approved' | 'rejected',
		tenant_uuid: string,
	): ApiWarning {
		const phrase = {
			submitted: 'confirm the submission',
			approved: 'confirm the approval',
			rejected: 'explain the rejection',
		}[event];
		return {
			code: 'notification.skipped.no-contact-email',
			text: `No email was sent to ${phrase} — the store hasn't set a contact email address. Update the tenant profile to receive notifications.`,
			meta: { channel: 'email', event: `payment-${event}`, tenant_uuid },
		};
	}

	private appUrl(): string {
		return String(this.config.get<string>('APP_URL') || 'http://localhost:5173').replace(/\/$/, '');
	}

	private fmtAmount(n: number | null | undefined, currency: string | undefined): string {
		if (n == null) return '—';
		return `${currency || 'PHP'} ${Number(n).toFixed(2)}`;
	}

	private async notifyPaymentApproved(
		payment: TenantSubscriptionPayment,
		tenant: Tenant,
		plan: SubscriptionPlan | undefined,
		activation_mode: 'immediate' | 'scheduled' | 'renewed',
		start: Date,
		end: Date,
		approved_by_name: string,
	): Promise<void> {
		const to = tenant.email_address;
		if (!to) {
			this.logger.warn(
				`Skip payment-approved email: tenant ${tenant.uuid} has no email_address on record.`,
			);
			return;
		}
		await this.mailer.sendTemplate(
			to,
			'payment-approved',
			{
				owner_name: tenant.owner_name || tenant.display_name || 'there',
				store_name: tenant.display_name,
				plan_name: plan?.name || payment.subscription_plan_name,
				amount_paid: this.fmtAmount(payment.amount_paid ?? null, tenant.currency),
				activation_mode,
				subscription_start: start.toISOString(),
				subscription_end: end.toISOString(),
				approved_by_name,
				login_url: `${this.appUrl()}/login`,
			},
			{ fromName: 'MyLab' },
		);
	}

	private async notifyPaymentRejected(
		payment: TenantSubscriptionPayment,
		tenant: Tenant,
		rejection_reason: string,
		rejected_by_name: string,
	): Promise<void> {
		const to = tenant.email_address;
		if (!to) return; // reject() already recorded a warning in this case
		await this.mailer.sendTemplate(
			to,
			'payment-rejected',
			{
				owner_name: tenant.owner_name || tenant.display_name || 'there',
				store_name: tenant.display_name,
				plan_name: payment.subscription_plan_name,
				amount_paid: this.fmtAmount(payment.amount_paid ?? null, tenant.currency),
				payment_reference_number: payment.payment_reference_number || null,
				rejection_reason,
				rejected_by_name,
				rejected_at: new Date().toISOString(),
				login_url: `${this.appUrl()}/login`,
			},
			{ fromName: 'MyLab' },
		);
	}

	/** Mark any earlier still-active history rows for this tenant as 'expired'. */
	private async expireOpenHistoryRows(trx: KnexTrx, tenant_uuid: string): Promise<void> {
		await TenantSubscriptionHistory.query(trx)
			.patch({ status: 'expired' } as any)
			.where({ tenant_uuid, status: 'active' });
	}

	/**
	 * Lazy per-tenant promotion. If the tenant's current plan has expired and
	 * a 'scheduled' history row is due to start, expire the old active row,
	 * activate the scheduled row, and refresh the tenant's current_* fields.
	 * Safe to call inside an existing transaction (pass trx) or standalone.
	 */
	async promoteScheduledForTenant(trx: KnexTrx | undefined, tenant_uuid: string): Promise<boolean> {
		const run = async (t: KnexTrx) => {
			const tenant = (await Tenant.query(t).findOne({ uuid: tenant_uuid })) as Tenant | undefined;
			if (!tenant) return false;

			const now = new Date();
			const expiry = tenant.current_subscription_expiry
				? new Date(tenant.current_subscription_expiry)
				: null;
			if (expiry && expiry > now) return false;

			const scheduled = (await TenantSubscriptionHistory.query(t)
				.where({ tenant_uuid, status: 'scheduled' })
				.andWhere('subscription_start', '<=', now)
				.orderBy('subscription_start', 'asc')
				.first()) as TenantSubscriptionHistory | undefined;
			if (!scheduled) return false;

			await this.expireOpenHistoryRows(t, tenant_uuid);

			await TenantSubscriptionHistory.query(t)
				.patch({ status: 'active' } as any)
				.where({ uuid: scheduled.uuid });

			await Tenant.query(t).patch({
				current_subscription_plan_uuid: scheduled.subscription_plan_uuid,
				current_subscription_days: scheduled.subscription_days,
				current_subscription_start: scheduled.subscription_start,
				current_subscription_expiry: scheduled.subscription_end,
				current_subscription_expiry_warning_days: scheduled.expiry_warning_days,
				current_subscription_plan_amount: scheduled.subscription_plan_amount,
			} as any).where({ uuid: tenant_uuid });

			return true;
		};

		if (trx) return run(trx);
		return objectionTransaction(TenantSubscriptionPayment.knex(), run);
	}

	// ─── PayPal integration ──────────────────────────────────────────────
	//
	// Two-track auto-approval flow:
	//   1. Tenant clicks a PayPal Smart Button on the Subscription page.
	//   2. Frontend calls createPaypalOrder() → we create a PayPal Order for
	//      the plan's price, return the order id, browser opens PayPal popup.
	//   3. On approve, frontend calls capturePaypalOrder() → we capture, verify
	//      amount vs. plan, insert a payment row (auto-approved), activate.
	//   4. In parallel, PayPal fires PAYMENT.CAPTURE.COMPLETED to our webhook.
	//      handlePaypalWebhookEvent() verifies signature, then does the same
	//      capture-lookup path. The unique index on paypal_capture_id makes
	//      the whole thing idempotent — whichever path wins, the other becomes
	//      a no-op.

	/**
	 * Prepare a PayPal Order for the tenant to pay. Returns the order id that
	 * the Smart Button consumes. Called once per checkout attempt.
	 */
	async createPaypalOrder(params: {
		tenant_uuid: string;
		subscription_plan_uuid: string;
		category?: 'renewal' | 'change';
	}): Promise<{ order_id: string; amount: number; currency: string }> {
		const cfg = readPaypalConfig();
		assertPaypalConfigured(cfg);

		const plan = (await SubscriptionPlan.query().findOne({ uuid: params.subscription_plan_uuid })) as
			| SubscriptionPlan
			| undefined;
		if (!plan) throw new BadRequestException('Subscription plan not found.');

		const tenant = (await Tenant.query().findOne({ uuid: params.tenant_uuid })) as Tenant | undefined;
		if (!tenant) throw new NotFoundException('Tenant not found.');

		// One pending payment at a time — same gate as /upload and /renewal.
		// Prevents a PayPal double-charge window when a receipt submission is
		// already awaiting review.
		const pending = await TenantSubscriptionPayment.query().findOne({
			tenant_uuid: params.tenant_uuid,
			payment_status: 'pending',
		});
		if (pending) {
			throw new BadRequestException(
				'You already have a pending payment awaiting review. Contact platform to void it before paying again.',
			);
		}

		const category: 'renewal' | 'change' = params.category === 'renewal' ? 'renewal' : 'change';

		// Renewal: charge the grandfathered amount from the tenant snapshot.
		// Change: charge the current catalog price.
		let amount: number;
		if (category === 'renewal') {
			if (tenant.current_subscription_plan_uuid !== plan.uuid) {
				throw new BadRequestException("Renewal must reference the tenant's current plan.");
			}
			amount = Number(tenant.current_subscription_plan_amount || 0);
			if (!(amount > 0)) {
				throw new BadRequestException(
					'Tenant has no recorded plan amount; cannot renew via PayPal (contact platform).',
				);
			}
		} else {
			amount = Number(plan.price || 0);
			if (!(amount > 0)) {
				throw new BadRequestException('This plan has no price; nothing to charge.');
			}
		}
		const currency = String(tenant.currency || 'PHP').toUpperCase();

		const order = await createOrder(cfg, {
			amount,
			currency,
			referenceId: `${tenant.uuid.slice(0, 8)}-${plan.code}`,
			description: `${tenant.display_name || 'MyLab'} — ${plan.name}`,
			// The custom_id round-trips to the webhook so we can locate the
			// tenant+plan+category even if the browser never calls capture.
			// PayPal restricts this field to [A-Za-z0-9_-] up to 127 chars.
			// Format: "<category>_<tenant_uuid>_<plan_uuid>" (3 parts).
			// Legacy orders (pre-renewal) used "<tenant_uuid>_<plan_uuid>"
			// (2 parts, no category) — the capture parser accepts both.
			customId: `${category}_${tenant.uuid}_${plan.uuid}`,
		});
		return { order_id: order.id, amount, currency };
	}

	/**
	 * Thin wrapper over createPaypalOrder for renewal checkouts. Category is
	 * server-set so the caller can't mis-stamp it.
	 */
	async createPaypalRenewalOrder(params: {
		tenant_uuid: string;
		subscription_plan_uuid: string;
	}): Promise<{ order_id: string; amount: number; currency: string }> {
		return this.createPaypalOrder({ ...params, category: 'renewal' });
	}

	/**
	 * Capture a PayPal Order. Both the browser (onApprove) and the webhook
	 * (PAYMENT.CAPTURE.COMPLETED) call into this via the outer entry points.
	 * The unique index on paypal_capture_id guarantees at-most-one payment
	 * row per capture — later callers hit the "already exists" branch and
	 * return the existing row.
	 */
	async capturePaypalOrder(params: {
		tenant_uuid: string;
		order_id: string;
		invoked_by: string;
	}): Promise<{
		payment: TenantSubscriptionPayment;
		activation_mode: 'immediate' | 'scheduled' | 'renewed' | 'noop';
		subscription_start?: Date;
		subscription_end?: Date;
		warnings: ApiWarning[];
	}> {
		const cfg = readPaypalConfig();
		assertPaypalConfigured(cfg);

		// Fast-path idempotency: if this order was already captured by us,
		// return the payment row without hitting PayPal again.
		const existingByOrder = (await TenantSubscriptionPayment.query().findOne({
			paypal_order_id: params.order_id,
		})) as TenantSubscriptionPayment | undefined;
		if (existingByOrder) {
			return {
				payment: existingByOrder,
				activation_mode: 'noop',
				warnings: [],
			};
		}

		const captured = await captureOrder(cfg, params.order_id);
		return this.persistCapturedPaypalOrder({
			tenant_uuid: params.tenant_uuid,
			captured,
			invoked_by: params.invoked_by,
		});
	}

	/**
	 * Turn a captured PayPal Order into a MyLab payment row + subscription
	 * activation. Verifies amount matches the expected price (plan.price for
	 * change, tenant snapshot for renewal) and dedupes on paypal_capture_id.
	 *
	 * NOTE: the one-pending-at-a-time gate lives in `createPaypalOrder` (and
	 * the two upload endpoints) but is NOT re-checked here. This method runs
	 * at capture time — by then PayPal has already moved money, so a late
	 * reject would orphan the charge. The window where a tenant could race a
	 * receipt submission in another tab AFTER order creation is seconds (fast
	 * checkout) to a few minutes (slow checkout); if it happens, both pending
	 * rows will appear in the admin dashboard and one can be voided.
	 * Acceptable trade-off.
	 */
	private async persistCapturedPaypalOrder(params: {
		tenant_uuid: string;
		captured: CapturedOrder;
		invoked_by: string;
	}): Promise<{
		payment: TenantSubscriptionPayment;
		activation_mode: 'immediate' | 'scheduled' | 'renewed' | 'noop';
		subscription_start?: Date;
		subscription_end?: Date;
		warnings: ApiWarning[];
	}> {
		const cap = params.captured?.purchase_units?.[0]?.payments?.captures?.[0];
		if (!cap) throw new BadRequestException('PayPal order has no capture record.');
		if (cap.status !== 'COMPLETED' && cap.status !== 'PENDING') {
			throw new BadRequestException(`PayPal capture status is ${cap.status}, not COMPLETED.`);
		}
		const capturedAmount = Number(cap.amount?.value || 0);
		const capturedCurrency = String(cap.amount?.currency_code || '').toUpperCase();

		// The custom_id we stamped in createOrder ties the capture back to a
		// specific category+tenant+plan triple, so the webhook path (no bearer
		// token, no caller-provided tenant) can still recover all three. See
		// the parser below for the exact format. PayPal may echo custom_id
		// back on either the purchase_unit or the capture, so check both.
		const customRaw =
			params.captured?.purchase_units?.[0]?.custom_id ||
			params.captured?.purchase_units?.[0]?.payments?.captures?.[0]?.custom_id ||
			'';
		let embeddedTenant: string | undefined;
		let embeddedPlan: string | undefined;
		let embeddedCategory: 'renewal' | 'change' = 'change';
		// Custom_id format:
		//   current:  "<category>_<tenant_uuid>_<plan_uuid>" (3 parts)
		//   legacy:   "<tenant_uuid>_<plan_uuid>"            (2 parts, implicit 'change')
		// UUIDs are 36 chars with hyphens. Category is 'renewal' | 'change'.
		const parts = customRaw.split('_');
		if (parts.length === 3 && (parts[0] === 'renewal' || parts[0] === 'change')
			&& parts[1].length === 36 && parts[2].length === 36) {
			embeddedCategory = parts[0] as 'renewal' | 'change';
			embeddedTenant = parts[1];
			embeddedPlan = parts[2];
		} else if (parts.length === 2 && parts[0].length === 36 && parts[1].length === 36) {
			embeddedTenant = parts[0];
			embeddedPlan = parts[1];
		}
		const tenant_uuid = params.tenant_uuid || embeddedTenant;
		if (!tenant_uuid) throw new BadRequestException('Could not resolve tenant for this PayPal order.');
		if (embeddedTenant && embeddedTenant !== tenant_uuid) {
			throw new BadRequestException('PayPal order belongs to a different tenant.');
		}
		if (!embeddedPlan) throw new BadRequestException('PayPal order is missing plan metadata.');

		return objectionTransaction(TenantSubscriptionPayment.knex(), async (trx) => {
			// Second idempotency check inside the transaction — the webhook and
			// the browser may race.
			const existingByCapture = (await TenantSubscriptionPayment.query(trx).findOne({
				paypal_capture_id: cap.id,
			})) as TenantSubscriptionPayment | undefined;
			if (existingByCapture) {
				return {
					payment: existingByCapture,
					activation_mode: 'noop' as const,
					warnings: [],
				};
			}

			const plan = (await SubscriptionPlan.query(trx).findOne({ uuid: embeddedPlan })) as
				| SubscriptionPlan
				| undefined;
			if (!plan) throw new BadRequestException('Subscription plan not found.');

			// Guard against tampered custom_id. For 'change', the captured amount
			// must match the plan's current catalog price. For 'renewal', it
			// must match the tenant's grandfathered amount.
			let expected: number;
			let snapshotDays: number;
			let snapshotAmount: number;
			if (embeddedCategory === 'renewal') {
				const tenantRow = (await Tenant.query(trx).findOne({ uuid: tenant_uuid })) as Tenant | undefined;
				if (!tenantRow) throw new NotFoundException('Tenant not found.');
				if (tenantRow.current_subscription_plan_uuid !== plan.uuid) {
					throw new BadRequestException("PayPal renewal plan no longer matches tenant's current plan.");
				}
				// Price grandfathered from tenant; duration from catalog.
				expected = Number(tenantRow.current_subscription_plan_amount || 0);
				snapshotAmount = expected;
				snapshotDays = Number(plan.days_duration) || 0;
				if (!(snapshotDays > 0)) {
					throw new BadRequestException('Plan has no duration configured; cannot renew.');
				}
			} else {
				expected = Number(plan.price || 0);
				snapshotAmount = expected;
				snapshotDays = Number(plan.days_duration) || 0;
			}
			if (Math.abs(capturedAmount - expected) > 0.01) {
				throw new BadRequestException(
					`PayPal amount ${capturedAmount} ${capturedCurrency} does not match expected ${expected}.`,
				);
			}

			const created = (await TenantSubscriptionPayment.query(trx).insertAndFetch({
				tenant_uuid,
				subscription_plan_uuid: plan.uuid,
				subscription_plan_code: plan.code,
				subscription_plan_name: plan.name,
				subscription_days: snapshotDays,
				subscription_plan_amount: snapshotAmount,
				amount_paid: capturedAmount,
				payment_status: 'pending',
				payment_category: embeddedCategory,
				payment_method: 'paypal',
				payment_method_name: 'PayPal',
				payment_reference_number: cap.id,
				payment_datetime: new Date().toISOString(),
				paypal_order_id: params.captured.id,
				paypal_capture_id: cap.id,
				created_by: params.invoked_by,
			} as any)) as unknown as TenantSubscriptionPayment;

			const activationResult = await this.applyApprovedPayment(trx, created, {
				// No admin approver — PayPal auto-approved. approved_by_uuid FKs
				// to admins, so it MUST be null; approved_by_name records who
				// initiated the checkout for the audit trail.
				approved_by_uuid: null,
				approved_by_name: `paypal:${params.invoked_by}`,
			});
			return {
				payment: activationResult.payment,
				activation_mode: activationResult.activation_mode,
				subscription_start: activationResult.subscription_start,
				subscription_end: activationResult.subscription_end,
				warnings: activationResult.warnings,
			};
		});
	}

	/**
	 * Handle an incoming PayPal webhook. Verifies the signature via PayPal's
	 * verify-webhook-signature endpoint, then dispatches on event type.
	 * PAYMENT.CAPTURE.COMPLETED is the only event we act on right now — refunds
	 * and disputes are logged only. Always resolves without throwing: PayPal
	 * treats non-2xx as a retry signal, and we've decided handled-and-ignored
	 * is a valid outcome.
	 */
	async handlePaypalWebhookEvent(
		headers: Record<string, any>,
		body: any,
	): Promise<{ handled: boolean; reason?: string }> {
		const cfg = readPaypalConfig();
		if (!cfg.clientId || !cfg.webhookId) {
			this.logger.warn('PayPal webhook received but PAYPAL_CLIENT_ID/PAYPAL_WEBHOOK_ID missing; dropping.');
			return { handled: false, reason: 'not-configured' };
		}
		const webhookHeaders = readWebhookHeaders(headers);
		const ok = await verifyWebhookSignature(cfg, webhookHeaders, body);
		if (!ok) {
			this.logger.warn(`PayPal webhook signature verification failed (transmission_id=${webhookHeaders.transmissionId}).`);
			return { handled: false, reason: 'signature-invalid' };
		}

		const eventType = String(body?.event_type || '');
		if (eventType !== 'PAYMENT.CAPTURE.COMPLETED') {
			this.logger.log(`PayPal webhook ${eventType} received; no action.`);
			return { handled: true, reason: 'ignored-event' };
		}

		// Resource for PAYMENT.CAPTURE.COMPLETED carries the capture object,
		// not the whole order. Get the order via supplementary_data to reuse
		// the same persist path as the browser capture.
		const orderId = String(body?.resource?.supplementary_data?.related_ids?.order_id || '');
		if (!orderId) {
			this.logger.warn('PayPal webhook capture event missing order_id.');
			return { handled: false, reason: 'missing-order-id' };
		}

		const captured = await getOrder(cfg, orderId);
		try {
			const result = await this.persistCapturedPaypalOrder({
				tenant_uuid: '',
				captured,
				invoked_by: 'webhook',
			});
			return { handled: true, reason: result.activation_mode };
		} catch (err: any) {
			this.logger.error(`PayPal webhook capture persist failed for order=${orderId}: ${err?.message}`);
			return { handled: false, reason: err?.message || 'persist-failed' };
		}
	}

	/**
	 * Sweep: promote every tenant whose current plan expired and who has a
	 * ready scheduled row. Returns the number of tenants promoted.
	 */
	async promoteScheduledSubscriptions(): Promise<number> {
		const now = new Date();
		const rows = (await TenantSubscriptionHistory.query()
			.select('tenant_uuid')
			.where({ status: 'scheduled' })
			.andWhere('subscription_start', '<=', now)) as Array<{ tenant_uuid: string }>;

		const tenantUuids = Array.from(new Set(rows.map((r) => r.tenant_uuid)));
		let promoted = 0;
		for (const tenant_uuid of tenantUuids) {
			const ok = await this.promoteScheduledForTenant(undefined, tenant_uuid);
			if (ok) promoted++;
		}
		return promoted;
	}

	/**
	 * Sweep: email the owner of every tenant whose active subscription will
	 * expire within its warning window (per-tenant override → plan setting →
	 * 7 days). Idempotent per subscription cycle — last_expiry_warning_sent_at
	 * is compared against current_subscription_start so a renewal naturally
	 * re-arms the warning for the next cycle.
	 */
	async notifyNearExpirySubscriptions(): Promise<number> {
		const now = new Date();
		// 60-day ceiling keeps the index scan bounded — the largest plan
		// warning window in practice is far below this.
		const maxWindow = new Date(now.getTime() + 60 * 86_400_000);

		const candidates = await Tenant.query()
			.whereNotNull('current_subscription_expiry')
			.where('current_subscription_expiry', '>', now)
			.where('current_subscription_expiry', '<=', maxWindow);

		let notified = 0;
		for (const tenant of candidates) {
			try {
				if (await this.sendExpiryWarningForTenant(tenant, now)) notified++;
			} catch (err: any) {
				this.logger.error(
					`Expiry warning for tenant ${tenant.uuid} failed: ${err?.message}`,
					err?.stack,
				);
			}
		}
		return notified;
	}

	private async sendExpiryWarningForTenant(tenant: Tenant, now: Date): Promise<boolean> {
		const expiry = tenant.current_subscription_expiry ? new Date(tenant.current_subscription_expiry) : null;
		if (!expiry || expiry <= now) return false;

		const plan = tenant.current_subscription_plan_uuid
			? await SubscriptionPlan.query().findById(tenant.current_subscription_plan_uuid)
			: null;

		const warningDays = Number(
			tenant.current_subscription_expiry_warning_days
				?? plan?.days_warning_for_near_expiry
				?? 7,
		);
		const daysRemaining = Math.ceil((expiry.getTime() - now.getTime()) / 86_400_000);
		if (daysRemaining > warningDays) return false;

		const lastSent = tenant.last_expiry_warning_sent_at ? new Date(tenant.last_expiry_warning_sent_at) : null;
		const subStart = tenant.current_subscription_start ? new Date(tenant.current_subscription_start) : null;
		if (lastSent && subStart && lastSent >= subStart) return false;

		const to = tenant.email_address;
		if (!to) {
			this.logger.debug(
				`Skip expiry warning for tenant ${tenant.uuid} (${tenant.display_name}): no email_address on record.`,
			);
			return false;
		}

		await this.mailer.sendTemplate(
			to,
			'subscription-expiring',
			{
				owner_name: tenant.owner_name || tenant.display_name || 'there',
				store_name: tenant.display_name,
				plan_name: plan?.name ?? null,
				subscription_end: expiry.toISOString(),
				days_remaining: daysRemaining,
				renewal_url: `${this.appUrl()}/subscription`,
			},
			{ fromName: 'MyLab' },
		);

		await Tenant.query().findById(tenant.uuid).patch({
			last_expiry_warning_sent_at: new Date(),
		});

		return true;
	}

}
