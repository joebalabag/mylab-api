import type { Knex } from 'knex';

/**
 * Backfill Terminal #1 for every pre-existing tenant. Idempotent: skips tenants
 * that already have at least one terminal row. The `created_by` seed signature
 * lets `down()` remove only our seeded rows and never touch operator-edited ones.
 */
const SEED_SIGNATURE = 'system:seed-2026-12-26';

export async function up(knex: Knex): Promise<void> {
	const tenants = await knex('tenants')
		.leftJoin('tenant_terminals', 'tenants.uuid', 'tenant_terminals.tenant_uuid')
		.whereNull('tenant_terminals.uuid')
		.select('tenants.uuid as uuid');

	if (tenants.length === 0) return;

	const rows = tenants.map((t: { uuid: string }) => ({
		tenant_uuid: t.uuid,
		terminal_number: 1,
		printer_type: 'thermal_58mm',
		printer_connection: 'usb',
		receipt_copies: 1,
		auto_print_receipt: false,
		open_cash_drawer: false,
		status: 'active',
		created_by: SEED_SIGNATURE,
	}));

	await knex('tenant_terminals').insert(rows);
}

export async function down(knex: Knex): Promise<void> {
	await knex('tenant_terminals')
		.where({ created_by: SEED_SIGNATURE, terminal_number: 1 })
		.del();
}
