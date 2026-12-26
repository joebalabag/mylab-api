import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsDateString, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, Max, Min } from 'class-validator';

const emptyToUndef = ({ value }: { value: any }) => (value === '' ? undefined : value);

/**
 * Base query for every /reports/* endpoint. All fields optional; endpoints
 * choose sensible defaults (usually last-30-days) when both bounds are omitted.
 * `tenant_uuid` is admin-only; user tokens are always scoped to their own
 * tenant by the controller.
 */
export class ReportsQueryDTO {
	@ApiProperty({ required: false, format: 'uuid', description: 'Admin only.' })
	@IsOptional()
	@IsUUID()
	tenant_uuid?: string;

	@ApiProperty({ required: false, example: '2026-08-01' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsDateString()
	date_from?: string;

	@ApiProperty({ required: false, example: '2026-08-31' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsDateString()
	date_to?: string;

	@ApiProperty({ required: false, description: 'Filter by cashier / recorder name (payments.created_by).' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	created_by?: string;

	@ApiProperty({ required: false, format: 'uuid', description: 'Filter cashier-sales to payments taken at a single terminal (payments.terminal_uuid).' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsUUID()
	terminal_uuid?: string;

	@ApiProperty({ required: false, description: 'Filter expenses to a single category. Omit for all.' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	category?: string;

	@ApiProperty({ required: false, description: 'Filter arrangements to a single payment_method (accounts_receivable | insurance | paid_outside | charity | other). Omit for all arrangements.' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	payment_method?: string;

	@ApiProperty({ required: false, description: 'Filter arrangements by settlement status: settled | outstanding. Omit for both.' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	settlement?: string;

	@ApiProperty({ required: false, default: 50 })
	@Transform(emptyToUndef)
	@IsOptional()
	@Type(() => Number)
	@IsInt()
	@Min(1)
	@Max(500)
	limit?: number = 50;
}

/**
 * Query for the X-Reading / Z-Reading endpoint. One shift's snapshot on a
 * single terminal for a single cashier on one business date. Backend treats
 * X (mid-shift) and Z (end-of-shift) identically — the frontend layers the
 * "shift closed" state on top of the same payload.
 */
export class XReadingQueryDTO {
	@ApiProperty({ required: false, format: 'uuid', description: 'Admin only.' })
	@IsOptional()
	@IsUUID()
	tenant_uuid?: string;

	@ApiProperty({ required: true, format: 'uuid', description: 'The terminal the shift was run on. Required — the reading is always per-terminal.' })
	@IsNotEmpty()
	@IsUUID()
	terminal_uuid!: string;

	@ApiProperty({ required: false, format: 'uuid', description: 'Cashier to report on. Defaults to the signed-in user when absent. Admin can specify any cashier.' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsUUID()
	cashier_uuid?: string;

	@ApiProperty({ required: false, example: '2026-12-25', description: 'Business date (YYYY-MM-DD). Defaults to today in Asia/Manila.' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'business_date must be YYYY-MM-DD' })
	business_date?: string;
}

/**
 * Year-scoped query for the Monthly reports. Defaults to the current year.
 */
export class ReportsYearQueryDTO {
	@ApiProperty({ required: false, format: 'uuid', description: 'Admin only.' })
	@IsOptional()
	@IsUUID()
	tenant_uuid?: string;

	@ApiProperty({ required: false, example: 2026 })
	@Transform(emptyToUndef)
	@IsOptional()
	@Type(() => Number)
	@IsInt()
	@Min(2000)
	@Max(2100)
	year?: number;
}
