import {
	Body,
	Controller,
	Delete,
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

import { TenantTerminalService } from './tenant-terminal.service';
import {
	CreateTenantTerminalDTO,
	SetTenantTerminalStatusDTO,
	TenantTerminalDashboardQueryDTO,
	UpdateTenantTerminalDTO,
} from './dto/tenant-terminal.dto';
import { TenantTerminal } from './tenant-terminal.model';

function resolveTenantScope(current: any, requestedTenantUuid?: string): string | undefined {
	if (current?.type === 'admin') return requestedTenantUuid;
	if (current?.type === 'user') return current.tenant_uuid;
	throw new ForbiddenException('Invalid token type.');
}

function assertOwnsTerminal(current: any, existing: TenantTerminal) {
	if (current?.type === 'admin') return;
	if (current?.type === 'user' && current.tenant_uuid === existing.tenant_uuid) return;
	throw new ForbiddenException('Terminal belongs to a different tenant.');
}

@ApiTags('Tenant Terminal')
@ApiBearerAuth('access-token')
@UseGuards(AuthGuard('jwt'))
@Controller('tenant-terminal')
export class TenantTerminalController {
	constructor(private readonly service: TenantTerminalService) {}

	@Get('/dashboard')
	@ApiOperation({
		summary:
			'Tenant Terminal - Dashboard list. Admin can filter by tenant_uuid; user is auto-scoped to own tenant. Filters: date range, status[], keywords, pagination.',
	})
	async dashboard(
		@Res() res: Response,
		@Query() filters: TenantTerminalDashboardQueryDTO,
		@CurrentUser() current: any,
	) {
		try {
			const scoped: TenantTerminalDashboardQueryDTO = {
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
	@ApiOperation({ summary: 'Tenant Terminal - View by uuid' })
	@ApiParam({ name: 'uuid', required: true })
	async view(@Res() res: Response, @Param('uuid') uuid: string, @CurrentUser() current: any) {
		try {
			const row = await this.service.findByUuid(uuid);
			if (!row) return ApiResponseHelper.sendNotFound(res, 'Terminal not found.');
			assertOwnsTerminal(current, row);
			return ApiResponseHelper.sendResponse(res, row);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Post('/create')
	@ApiOperation({ summary: 'Tenant Terminal - Create' })
	@ApiBody({ type: CreateTenantTerminalDTO })
	async create(
		@Res() res: Response,
		@Body() data: CreateTenantTerminalDTO,
		@CurrentUser() current: any,
	) {
		try {
			const tenant_uuid = resolveTenantScope(current, data.tenant_uuid);
			if (!tenant_uuid) {
				return ApiResponseHelper.sendBadRequest(res, 'tenant_uuid is required.');
			}

			if (current?.type === 'admin' && !(await this.service.tenantExists(tenant_uuid))) {
				return ApiResponseHelper.sendBadRequest(res, 'Tenant does not exist.');
			}

			if (
				data.terminal_number !== undefined &&
				(await this.service.terminalNumberTaken(tenant_uuid, data.terminal_number))
			) {
				return ApiResponseHelper.sendAlreadyExist(
					res,
					'Terminal number already exists for this tenant.',
				);
			}

			const created = await this.service.create({
				tenant_uuid,
				terminal_number: data.terminal_number,
				printer_name: data.printer_name,
				printer_type: data.printer_type,
				printer_connection: data.printer_connection,
				printer_ip: data.printer_ip,
				printer_port: data.printer_port,
				receipt_copies: data.receipt_copies,
				auto_print_receipt: data.auto_print_receipt,
				open_cash_drawer: data.open_cash_drawer,
				created_by: current?.name || current?.username || 'system',
			});
			return ApiResponseHelper.sendResponse(res, created, 'Terminal created.');
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Patch('/update/:uuid')
	@ApiOperation({ summary: 'Tenant Terminal - Update' })
	@ApiParam({ name: 'uuid', required: true })
	@ApiBody({ type: UpdateTenantTerminalDTO })
	async update(
		@Res() res: Response,
		@Param('uuid') uuid: string,
		@Body() data: UpdateTenantTerminalDTO,
		@CurrentUser() current: any,
	) {
		try {
			const existing = await this.service.findByUuid(uuid);
			if (!existing) return ApiResponseHelper.sendNotFound(res, 'Terminal not found.');
			assertOwnsTerminal(current, existing);

			if (data.terminal_number && data.terminal_number !== existing.terminal_number) {
				if (
					await this.service.terminalNumberTaken(
						existing.tenant_uuid,
						data.terminal_number,
						uuid,
					)
				) {
					return ApiResponseHelper.sendAlreadyExist(
						res,
						'Terminal number already exists for this tenant.',
					);
				}
			}

			const patch: any = { ...data, updated_by: current?.name || current?.username || 'system' };
			const updated = await this.service.update(uuid, patch);
			return ApiResponseHelper.sendResponse(res, updated, 'Terminal updated.');
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Delete('/delete/:uuid')
	@ApiOperation({ summary: 'Tenant Terminal - Delete' })
	@ApiParam({ name: 'uuid', required: true })
	async delete(@Res() res: Response, @Param('uuid') uuid: string, @CurrentUser() current: any) {
		try {
			const existing = await this.service.findByUuid(uuid);
			if (!existing) return ApiResponseHelper.sendNotFound(res, 'Terminal not found.');
			assertOwnsTerminal(current, existing);

			const count = await this.service.delete(uuid);
			return ApiResponseHelper.sendResponse(res, { uuid, deleted: count }, 'Terminal deleted.');
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}

	@Patch('/set-status/:uuid')
	@ApiOperation({ summary: 'Tenant Terminal - Set active / inactive' })
	@ApiParam({ name: 'uuid', required: true })
	@ApiBody({ type: SetTenantTerminalStatusDTO })
	async setStatus(
		@Res() res: Response,
		@Param('uuid') uuid: string,
		@Body() data: SetTenantTerminalStatusDTO,
		@CurrentUser() current: any,
	) {
		try {
			const existing = await this.service.findByUuid(uuid);
			if (!existing) return ApiResponseHelper.sendNotFound(res, 'Terminal not found.');
			assertOwnsTerminal(current, existing);

			const updated = await this.service.setStatus(
				uuid,
				data.status,
				current?.name || current?.username || 'system',
			);
			return ApiResponseHelper.sendResponse(res, updated, `Terminal set to ${data.status}.`);
		} catch (error: any) {
			return ApiResponseHelper.sendResponse(res, null, error?.message, error?.status ?? 500);
		}
	}
}
