import { Controller, ForbiddenException, Get, Query, Res, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { ApiResponseHelper } from '@/common/helpers/response.helper';
import { CurrentUser } from '@/common/decorators/current-user.decorator';
import { DEFAULT_TENANT_TIMEZONE } from '@/common/helpers/timezone.helper';
import { OwnerService } from '../owner/owner.service';
import { ReportsService } from './reports.service';
import { ReportsQueryDTO, ReportsYearQueryDTO, XReadingQueryDTO } from './dto/reports-query.dto';

@ApiTags('Reports')
@ApiBearerAuth('access-token')
@UseGuards(AuthGuard('jwt'))
@Controller('reports')
export class ReportsController {
	constructor(
		private readonly service: ReportsService,
		private readonly ownerService: OwnerService,
	) {}

	// Resolve the tenant_uuid the caller is allowed to run a report against.
	//   - admin: pass through whatever tenant_uuid they ask for (super has
	//            cross-tenant visibility by design).
	//   - user:  always locked to their JWT's tenant_uuid.
	//   - owner: requires the query's tenant_uuid, AND the owner must own it.
	private async scope(current: any, requested?: string): Promise<string> {
		if (current?.type === 'admin') {
			if (!requested) throw new ForbiddenException('tenant_uuid is required for admin token.');
			return requested;
		}
		if (current?.type === 'user' && current.tenant_uuid) return current.tenant_uuid;
		if (current?.type === 'owner' && current.uuid) {
			if (!requested) throw new ForbiddenException('tenant_uuid is required for owner token.');
			if (!(await this.ownerService.ownsTenant(current.uuid, requested))) {
				throw new ForbiddenException('Tenant is not owned by the signed-in owner.');
			}
			return requested;
		}
		throw new ForbiddenException('Invalid token type.');
	}

	@Get('/summary')
	@ApiOperation({ summary: 'Reports - Overview KPIs for the range (revenue, discounts, voids, expenses, net).' })
	async summary(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.summary(t, q.date_from, q.date_to));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/monthly-sales')
	@ApiOperation({ summary: 'Reports - 12-month sales breakdown for the given year.' })
	async monthlySales(@Res() res: Response, @Query() q: ReportsYearQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			const year = q.year ?? new Date().getFullYear();
			return ApiResponseHelper.sendResponse(res, await this.service.monthlySales(t, year));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/monthly-tests')
	@ApiOperation({ summary: 'Reports - 12-month test volume breakdown for the given year.' })
	async monthlyTests(@Res() res: Response, @Query() q: ReportsYearQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			const year = q.year ?? new Date().getFullYear();
			return ApiResponseHelper.sendResponse(res, await this.service.monthlyTests(t, year));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	// Today's business date in the tenant's TZ (Asia/Manila), YYYY-MM-DD.
	// Lives on the controller because the service shouldn't be guessing dates
	// on its own — the caller passes in a concrete business_date.
	private todayISO(): string {
		const parts = new Intl.DateTimeFormat('en-GB', {
			timeZone: DEFAULT_TENANT_TIMEZONE,
			year: 'numeric', month: '2-digit', day: '2-digit',
		}).formatToParts(new Date());
		const p: Record<string, string> = {};
		for (const x of parts) p[x.type] = x.value;
		return `${p.year}-${p.month}-${p.day}`;
	}

	@Get('/x-reading')
	@ApiOperation({ summary: 'Reports - X/Z Reading: per-terminal, per-cashier shift snapshot for a single business date. Backs both X (mid-shift) and Z (end-of-shift) — same payload.' })
	async xReading(@Res() res: Response, @Query() q: XReadingQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			const business_date = q.business_date ?? this.todayISO();

			// Cashier resolution:
			//   - cashier_uuid present: resolve against users table and filter by
			//     their stamped display name.
			//   - user token with no cashier_uuid: lock to the signed-in user —
			//     cashiers never see peers' shift totals in their own X/Z.
			//   - admin/owner with no cashier_uuid: aggregate across every
			//     cashier on the (terminal × business_date) scope.
			let cashier_uuid: string | null = q.cashier_uuid ?? null;
			if (!cashier_uuid && current?.type === 'user' && current.uuid) {
				cashier_uuid = current.uuid;
			}
			const cashier_created_by: string | null = null;

			return ApiResponseHelper.sendResponse(
				res,
				await this.service.xReading(t, q.terminal_uuid, business_date, cashier_created_by, cashier_uuid),
			);
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/cashier-sales')
	@ApiOperation({ summary: 'Reports - Sales grouped by cashier (created_by). Optional created_by and terminal_uuid filters.' })
	async cashierSales(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.cashierSales(t, q.date_from, q.date_to, q.created_by, q.terminal_uuid));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/voids')
	@ApiOperation({ summary: 'Reports - Voided payments in the range (row list + total).' })
	async voids(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.voids(t, q.date_from, q.date_to, q.created_by));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/daily-sales')
	@ApiOperation({ summary: 'Reports - Daily sales tape (revenue, cash-only subtotal, discounts, count).' })
	async dailySales(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.dailySales(t, q.date_from, q.date_to));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/daily-detailed-sales')
	@ApiOperation({ summary: 'Reports - Per-payment detail rows with itemized tests, grouped by day.' })
	async dailyDetailedSales(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.dailyDetailedSales(t, q.date_from, q.date_to));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/expenses')
	@ApiOperation({ summary: 'Reports - Expense report. Filter by date range + optional single category.' })
	async expenses(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.expenses(t, q.date_from, q.date_to, q.category));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/daily-tests')
	@ApiOperation({ summary: 'Reports - Daily test volume (qty, unique tests, orders, revenue).' })
	async dailyTests(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.dailyTests(t, q.date_from, q.date_to));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/discounts')
	@ApiOperation({ summary: 'Reports - Discount usage: code, count, amount given away.' })
	async discounts(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.discounts(t, q.date_from, q.date_to));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/arrangements')
	@ApiOperation({ summary: 'Reports - Non-cash arrangement payments (A/R, Insurance, Paid Outside, Charity, Other) with settlement status + aging.' })
	async arrangements(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.arrangements(t, q.date_from, q.date_to, q.payment_method, q.settlement));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/payment-summary')
	@ApiOperation({ summary: 'Reports - Payment method × status breakdown.' })
	async paymentSummary(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.paymentSummary(t, q.date_from, q.date_to));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/test-analytics/volume')
	@ApiOperation({ summary: 'Reports - Test volume timeseries + top-20 tests by count.' })
	async testVolume(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.testVolume(t, q.date_from, q.date_to));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/test-analytics/categories')
	@ApiOperation({ summary: 'Reports - Test category / department mix.' })
	async testCategories(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.testCategoryMix(t, q.date_from, q.date_to));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}

	@Get('/test-analytics/tat')
	@ApiOperation({ summary: 'Reports - Turnaround time (requisition → finalized report) per category. Median / p95 / avg hours.' })
	async testTAT(@Res() res: Response, @Query() q: ReportsQueryDTO, @CurrentUser() current: any) {
		try {
			const t = await this.scope(current, q.tenant_uuid);
			return ApiResponseHelper.sendResponse(res, await this.service.testTAT(t, q.date_from, q.date_to));
		} catch (e: any) { return ApiResponseHelper.sendResponse(res, null, e?.message, e?.status ?? 500); }
	}
}
