import { Injectable } from '@nestjs/common';
import { Tenant } from '../tenant/tenant.model';
import { TenantTerminal } from './tenant-terminal.model';
import { applyPagination, PagedResult } from '@/common/helpers/pagination.helper';
import { TenantTerminalDashboardQueryDTO } from './dto/tenant-terminal.dto';

@Injectable()
export class TenantTerminalService {
	async listDashboard(filters: TenantTerminalDashboardQueryDTO): Promise<PagedResult<TenantTerminal>> {
		const query = TenantTerminal.query().orderBy('terminal_number', 'asc');

		if (filters.tenant_uuid) query.where('tenant_uuid', filters.tenant_uuid);

		if (filters.date_from) query.where('created_at', '>=', filters.date_from);
		if (filters.date_to) query.where('created_at', '<=', `${filters.date_to} 23:59:59`);

		if (filters.status && filters.status.length) {
			query.whereIn('status', filters.status);
		}

		if (filters.keywords) {
			const kw = `%${filters.keywords}%`;
			query.where((qb) => {
				qb.where('printer_name', 'ilike', kw)
					.orWhere('printer_type', 'ilike', kw)
					.orWhere('printer_ip', 'ilike', kw)
					.orWhereRaw('CAST(terminal_number AS TEXT) ILIKE ?', [kw]);
			});
		}

		return applyPagination<TenantTerminal>(query as any, filters.page_number, filters.page_size);
	}

	async findByUuid(uuid: string): Promise<TenantTerminal | undefined> {
		return TenantTerminal.query().findOne({ uuid }) as unknown as TenantTerminal | undefined;
	}

	async tenantExists(tenant_uuid: string): Promise<boolean> {
		const row = await Tenant.query().findOne({ uuid: tenant_uuid });
		return !!row;
	}

	async terminalNumberTaken(
		tenant_uuid: string,
		terminal_number: number,
		excludeUuid?: string,
	): Promise<boolean> {
		const q = TenantTerminal.query().where({ tenant_uuid, terminal_number });
		if (excludeUuid) q.andWhereNot('uuid', excludeUuid);
		const row = await q.first();
		return !!row;
	}

	async nextTerminalNumber(tenant_uuid: string): Promise<number> {
		const row = (await TenantTerminal.query()
			.where({ tenant_uuid })
			.max('terminal_number as max')
			.first()) as any;
		return (row?.max ?? 0) + 1;
	}

	async create(data: {
		tenant_uuid: string;
		terminal_number?: number;
		printer_name?: string;
		printer_type?: string;
		printer_connection?: string;
		printer_ip?: string;
		printer_port?: number;
		receipt_copies?: number;
		auto_print_receipt?: boolean;
		open_cash_drawer?: boolean;
		created_by: string;
	}): Promise<TenantTerminal> {
		const terminal_number =
			data.terminal_number ?? (await this.nextTerminalNumber(data.tenant_uuid));

		return TenantTerminal.query().insertAndFetch({
			tenant_uuid: data.tenant_uuid,
			terminal_number,
			printer_name: data.printer_name,
			printer_type: data.printer_type,
			printer_connection: data.printer_connection,
			printer_ip: data.printer_ip,
			printer_port: data.printer_port,
			receipt_copies: data.receipt_copies ?? 1,
			auto_print_receipt: data.auto_print_receipt ?? false,
			open_cash_drawer: data.open_cash_drawer ?? false,
			status: 'active',
			created_by: data.created_by,
		} as any) as unknown as TenantTerminal;
	}

	async update(
		uuid: string,
		data: Partial<TenantTerminal> & { updated_by: string },
	): Promise<TenantTerminal | undefined> {
		return TenantTerminal.query().patchAndFetchById(uuid, data as any) as unknown as
			| TenantTerminal
			| undefined;
	}

	async delete(uuid: string): Promise<number> {
		return TenantTerminal.query().delete().where({ uuid });
	}

	async setStatus(
		uuid: string,
		status: 'active' | 'inactive',
		updated_by: string,
	): Promise<TenantTerminal | undefined> {
		return this.update(uuid, { status, updated_by } as any);
	}
}
