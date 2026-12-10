import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
	ArrayMaxSize,
	ArrayMinSize,
	IsArray,
	IsDateString,
	IsIn,
	IsNotEmpty,
	IsNumber,
	IsObject,
	IsOptional,
	IsString,
	IsUUID,
	MaxLength,
	Min,
	ValidateNested,
} from 'class-validator';
import { DashboardQueryDTO } from '@/common/dto/dashboard-query.dto';

const emptyToUndef = ({ value }: { value: any }) => (value === '' ? undefined : value);

/**
 * Body is now JSON — the receipt file was already uploaded via
 * POST /api/ai-extraction/receipt; the caller passes back that URL.
 */
export class UploadSubscriptionPaymentDTO {
	@ApiProperty({
		required: false,
		format: 'uuid',
		description:
			'Tenant UUID. Required with an admin token. Ignored/overridden when using a user token (auto-scoped).',
	})
	@IsOptional()
	@IsUUID()
	tenant_uuid?: string;

	@ApiProperty({ required: true, format: 'uuid', description: 'Subscription plan to purchase' })
	@IsNotEmpty()
	@IsUUID()
	subscription_plan_uuid!: string;

	@ApiProperty({
		required: true,
		example: 199,
		description: 'Amount the tenant paid — may differ from the plan price.',
	})
	@Type(() => Number)
	@IsNumber()
	@Min(0)
	amount_paid!: number;

	@ApiProperty({
		required: false,
		example: '/public/uploads/ai-extraction/receipts/2026/07/xxxx.png',
		description:
			'Public URL of the proof-of-payment file previously uploaded via /ai-extraction/receipt.',
	})
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(1000)
	payment_attachment_url?: string;

	/* Prefill / override fields. These are what the frontend collected from
	   the AI extraction preview (and possibly edited before submitting). */

	@ApiProperty({ required: false })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(255)
	payment_reference_number?: string;

	@ApiProperty({ required: false })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(255)
	payee_account_number?: string;

	@ApiProperty({ required: false, example: 'ewallet' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(100)
	payment_method?: string;

	@ApiProperty({ required: false, example: 'GCash' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(255)
	payment_method_name?: string;

	@ApiProperty({ required: false, example: '2026-07-03T10:15:00+08:00' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsDateString()
	payment_datetime?: string;

	@ApiProperty({
		required: false,
		description:
			'Optional raw AI extraction blob from /ai-extraction/receipt (for audit / re-processing). Stored as-is in ai_extraction JSONB.',
	})
	@IsOptional()
	@IsObject()
	ai_extraction?: any;
}

export class ApproveSubscriptionPaymentDTO {
	@ApiProperty({
		required: false,
		description: 'Optional override for the subscription start date. Defaults to now (or the current plan expiry when scheduled).',
	})
	@Transform(emptyToUndef)
	@IsOptional()
	@IsDateString()
	subscription_start?: string;

	@ApiProperty({
		required: false,
		description:
			'Optional override for the subscription expiry date. When set, bypasses the 5-day auto-approve block and takes precedence over plan.days_duration (hard override).',
	})
	@Transform(emptyToUndef)
	@IsOptional()
	@IsDateString()
	subscription_end?: string;
}

export class RejectSubscriptionPaymentDTO {
	@ApiProperty({ required: true })
	@IsNotEmpty()
	@IsString()
	rejection_reason!: string;
}

export class VoidSubscriptionPaymentDTO {
	@ApiProperty({ required: true, description: 'Audit reason recorded on the voided payment.' })
	@IsNotEmpty()
	@IsString()
	void_reason!: string;
}

export class CreatePaypalOrderDTO {
	@ApiProperty({
		required: false,
		format: 'uuid',
		description: 'Tenant UUID. Required with an admin token. Ignored/overridden when using a user token.',
	})
	@IsOptional()
	@IsUUID()
	tenant_uuid?: string;

	@ApiProperty({ required: true, format: 'uuid', description: 'Subscription plan to purchase' })
	@IsNotEmpty()
	@IsUUID()
	subscription_plan_uuid!: string;
}

export class CapturePaypalOrderDTO {
	@ApiProperty({
		required: false,
		format: 'uuid',
		description: 'Tenant UUID. Required with an admin token. Ignored/overridden when using a user token.',
	})
	@IsOptional()
	@IsUUID()
	tenant_uuid?: string;

	@ApiProperty({ required: true, description: 'PayPal order id returned by createPaypalOrder.' })
	@IsNotEmpty()
	@IsString()
	@MaxLength(64)
	order_id!: string;
}

export class SubscriptionPaymentDashboardQueryDTO extends DashboardQueryDTO {
	@ApiProperty({ required: false, format: 'uuid', description: 'Filter to a specific tenant (admin only)' })
	@IsOptional()
	@IsUUID()
	tenant_uuid?: string;

	@ApiProperty({ required: false, enum: ['pending', 'approved', 'rejected', 'voided'] })
	@IsOptional()
	@IsIn(['pending', 'approved', 'rejected', 'voided'])
	payment_status?: 'pending' | 'approved' | 'rejected' | 'voided';
}

export class RecordGroupAllocationDTO {
	@ApiProperty({ required: true, format: 'uuid', description: 'Tenant this allocation applies to (must also appear in tenant_uuids).' })
	@IsNotEmpty()
	@IsUUID()
	tenant_uuid!: string;

	@ApiProperty({ required: true, example: 199, description: 'Per-tenant share of the lump sum. Defaults client-side to the tenant\'s grandfathered price.' })
	@Type(() => Number)
	@IsNumber()
	@Min(0)
	amount_paid!: number;

	@ApiProperty({
		required: false,
		example: '2027-01-10',
		description:
			'Optional end-date override. When provided, the renewed cycle ends on this date (admin extends the tenant). When omitted, the payment is recorded without changing the tenant\'s current expiry (bookkeeping-only).',
	})
	@Transform(emptyToUndef)
	@IsOptional()
	@IsDateString()
	subscription_end?: string;
}

/**
 * Super-admin only — record one off-platform payment that renews 1..50 tenants
 * in a single atomic transaction. Each tenant renews its OWN current plan at
 * its OWN grandfathered price (tenants.current_subscription_plan_amount). No
 * shared plan uuid.
 *
 * Per-allocation semantics:
 *   - With `subscription_end`: full renewal — extends tenant's current expiry to
 *     the override date and writes a history row.
 *   - Without `subscription_end`: bookkeeping-only — payment row is inserted and
 *     marked approved, but the tenant's expiry and history are left untouched.
 *
 * On any failure (missing tenant, no current plan, pending payment, invalid
 * override, etc.), the entire group rolls back.
 */
export class RecordGroupPaymentDTO {
	@ApiProperty({
		required: true,
		type: [String],
		format: 'uuid',
		description: 'Tenants receiving this payment. 1..50. Order preserved. Must be unique. Every tenant must have current_subscription_plan_uuid set.',
	})
	@IsArray()
	@ArrayMinSize(1)
	@ArrayMaxSize(50)
	@IsUUID('all', { each: true })
	tenant_uuids!: string[];

	@ApiProperty({
		required: true,
		type: [RecordGroupAllocationDTO],
		description: 'One entry per tenant in tenant_uuids. Σ allocations.amount_paid must equal total_amount_paid (±0.01).',
	})
	@IsArray()
	@ArrayMinSize(1)
	@ArrayMaxSize(50)
	@ValidateNested({ each: true })
	@Type(() => RecordGroupAllocationDTO)
	allocations!: RecordGroupAllocationDTO[];

	@ApiProperty({ required: true, example: 796, description: 'Lump-sum total — cross-checked against Σ allocations.amount_paid.' })
	@Type(() => Number)
	@IsNumber()
	@Min(0)
	total_amount_paid!: number;

	@ApiProperty({ required: false, example: '/public/uploads/ai-extraction/receipts/2026/12/xxxx.png' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(1000)
	payment_attachment_url?: string;

	@ApiProperty({ required: false })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(255)
	payment_reference_number?: string;

	@ApiProperty({ required: false })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(255)
	payee_account_number?: string;

	@ApiProperty({ required: false, example: 'ewallet' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(100)
	payment_method?: string;

	@ApiProperty({ required: false, example: 'GCash' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(255)
	payment_method_name?: string;

	@ApiProperty({ required: false, example: '2026-12-10T10:15:00+08:00' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsDateString()
	payment_datetime?: string;

	@ApiProperty({
		required: false,
		description: 'Optional raw AI extraction blob. Stored on every sibling row — same payment, same receipt.',
	})
	@IsOptional()
	@IsObject()
	ai_extraction?: any;
}
