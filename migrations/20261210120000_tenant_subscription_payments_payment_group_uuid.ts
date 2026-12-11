import type { Knex } from 'knex';

/**
 * Add `payment_group_uuid` to `tenant_subscription_payments` so that N rows
 * written together by the super-admin "Record payment for multiple tenants"
 * flow share a common tag. Nullable because:
 *   - existing rows have no group,
 *   - single-tenant records written by the group endpoint also share a uuid
 *     for uniform audit, but the legacy single-tenant /upload flow stays NULL.
 *
 * No parent table, no FK: the lump sum, reference number, attachment, method,
 * and datetime are duplicated across sibling rows anyway (that's how the
 * existing schema stores them). A tag column gives the same UX value with
 * a fraction of the schema churn.
 *
 * Partial index — only indexes non-null values so legacy rows (all NULL) don't
 * bloat the index.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('tenant_subscription_payments', (table) => {
    table.uuid('payment_group_uuid').nullable();
  });
  await knex.raw(
    'CREATE INDEX idx_tsp_payment_group_uuid ' +
    'ON tenant_subscription_payments(payment_group_uuid) ' +
    'WHERE payment_group_uuid IS NOT NULL',
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP INDEX IF EXISTS idx_tsp_payment_group_uuid');
  await knex.schema.alterTable('tenant_subscription_payments', (table) => {
    table.dropColumn('payment_group_uuid');
  });
}
