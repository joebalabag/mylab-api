import type { Knex } from 'knex';

/**
 * Per-tenant cashier terminals. Each tenant gets at least one row (Terminal #1,
 * seeded on tenant creation / backfill) and can CRUD more from Company Settings.
 * The row captures per-station printer config so the cashier view can print
 * silently via ESC/POS or the POS Print Helper spooler.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable('tenant_terminals', (table) => {
		table.string('uuid').defaultTo(knex.raw('uuid_generate_v4()')).primary();
		table.string('tenant_uuid').notNullable().references('uuid').inTable('tenants').onDelete('CASCADE');

		table.integer('terminal_number').notNullable();

		table.string('printer_name', 255).nullable();
		table.string('printer_type', 100).nullable();
		table.string('printer_connection', 50).nullable();
		table.string('printer_ip', 100).nullable();
		table.integer('printer_port').nullable();

		table.integer('receipt_copies').notNullable().defaultTo(1);
		table.boolean('auto_print_receipt').notNullable().defaultTo(false);
		table.boolean('open_cash_drawer').notNullable().defaultTo(false);

		table.string('status', 50).notNullable().defaultTo('active');
		table.string('created_by', 255).nullable();
		table.string('updated_by', 255).nullable();
		table.timestamps(true, true);

		table.unique(['tenant_uuid', 'terminal_number']);
		table.index(['tenant_uuid', 'status']);
	});
}

export async function down(knex: Knex): Promise<void> {
	await knex.schema.dropTable('tenant_terminals');
}
