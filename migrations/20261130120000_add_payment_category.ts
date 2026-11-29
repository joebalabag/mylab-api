import type { Knex } from 'knex';

/**
 * Adds `payment_category` to `tenant_subscription_payments`. Two values:
 *   - 'change'  (default, existing behavior — create a new subscription cycle)
 *   - 'renewal' (new — extend the current cycle's expiry; no new history row)
 *
 * The column is VARCHAR(16) (no DB enum) to stay consistent with the rest of
 * the status columns in this table.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('tenant_subscription_payments', (table) => {
    table.string('payment_category', 16).notNullable().defaultTo('change');
  });
  // Belt + suspenders: backfill any pre-existing rows.
  await knex('tenant_subscription_payments').update({ payment_category: 'change' });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('tenant_subscription_payments', (table) => {
    table.dropColumn('payment_category');
  });
}
