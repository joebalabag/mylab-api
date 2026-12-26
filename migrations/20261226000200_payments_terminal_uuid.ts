import type { Knex } from 'knex';

/**
 * Link each payment to the terminal that took it. Nullable so legacy rows
 * (pre-terminal feature) stay valid. ON DELETE RESTRICT so a tenant can't
 * delete a terminal that has receipts attached — the service surfaces this
 * as a friendly error.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.alterTable('payments', (table) => {
		table.string('terminal_uuid').nullable().references('uuid').inTable('tenant_terminals').onDelete('RESTRICT');
		table.index(['terminal_uuid']);
	});
}

export async function down(knex: Knex): Promise<void> {
	await knex.schema.alterTable('payments', (table) => {
		table.dropIndex(['terminal_uuid']);
		table.dropColumn('terminal_uuid');
	});
}
