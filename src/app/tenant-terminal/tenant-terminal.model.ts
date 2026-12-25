import { Model } from 'objection';

export class TenantTerminal extends Model {
	static tableName = 'tenant_terminals';
	static idColumn = 'uuid';

	uuid!: string;
	tenant_uuid!: string;
	terminal_number!: number;
	printer_name?: string;
	printer_type?: string;
	printer_connection?: string;
	printer_ip?: string;
	printer_port?: number;
	receipt_copies!: number;
	auto_print_receipt!: boolean;
	open_cash_drawer!: boolean;
	status!: string;
	created_by?: string;
	updated_by?: string;
	created_at?: Date;
	updated_at?: Date;
}
