import type { Knex } from 'knex';

/**
 * X-Reading / Z-Reading report access rows. Mirrors 20261226000400 and the
 * earlier 20260925000100 report-backfill pattern: inserts the two new
 * access_templates catalogue rows and backfills user_accesses for existing
 * users on upgrade so Dashboard holders see the new reports immediately.
 *
 * Two new catalogue rows (slot into the 400-series reports block):
 *   - navigation_id 414: 'reports' → 'x-reading'
 *   - navigation_id 415: 'reports' → 'z-reading'
 *
 * Grant rule: anyone with Dashboard access (nav 300) gets both — same rule
 * used for the Census and generic report backfills, since Dashboard holders
 * are the "trusted with reports" cohort by precedent. Cashiers without
 * Dashboard access can still be granted individually from User Access.
 *
 * Idempotent on both halves (template upsert + grant upsert). down() deletes
 * only the two template rows this migration introduced and the grants
 * stamped with this migration's created_by.
 */

const TEMPLATE_ROWS = [
	{
		navigation_id: 414,
		catalog_id: 15,
		catalog: 'reports',
		main_navigation: 'reports',
		sub_navigation: 'x-reading',
		remarks: 'Mid-shift X-Reading — payment-method breakdown, cash collected, and expected drawer total for a terminal / cashier / business date. Non-destructive and reprintable.',
	},
	{
		navigation_id: 415,
		catalog_id: 16,
		catalog: 'reports',
		main_navigation: 'reports',
		sub_navigation: 'z-reading',
		remarks: 'End-of-shift Z-Reading — same breakdown as X plus closing cash entry, over/short calculation, and closes the shift so the same terminal / cashier / date cannot re-open without a new business date.',
	},
] as const;

const MIGRATION_TAG = 'migration:20261226000500';
const DASHBOARD_NAV_ID = 300;

async function upsertTemplate(knex: Knex, row: typeof TEMPLATE_ROWS[number]): Promise<void> {
	const existing = await knex('access_templates')
		.where({
			catalog: row.catalog,
			main_navigation: row.main_navigation,
			sub_navigation: row.sub_navigation,
		})
		.first('uuid');
	if (existing) return;
	await knex('access_templates').insert({
		navigation_id: row.navigation_id,
		catalog_id: row.catalog_id,
		catalog: row.catalog,
		main_navigation: row.main_navigation,
		sub_navigation: row.sub_navigation,
		remarks: row.remarks,
		has_access: false,
		created_by: MIGRATION_TAG,
	});
}

async function grantIfMissing(
	knex: Knex,
	user: { user_uuid: string; tenant_uuid: string },
	template: any,
): Promise<void> {
	const existing = await knex('user_accesses')
		.where({ user_uuid: user.user_uuid, navigation_id: template.navigation_id })
		.first('uuid');
	if (existing) return;
	await knex('user_accesses').insert({
		tenant_uuid: user.tenant_uuid,
		user_uuid: user.user_uuid,
		navigation_id: template.navigation_id,
		catalog_id: template.catalog_id,
		catalog: template.catalog,
		main_navigation: template.main_navigation,
		sub_navigation: template.sub_navigation,
		remarks: template.remarks ?? null,
		has_access: true,
		created_by: MIGRATION_TAG,
	});
}

export async function up(knex: Knex): Promise<void> {
	for (const row of TEMPLATE_ROWS) {
		await upsertTemplate(knex, row);
	}

	const tpls = await knex('access_templates')
		.whereIn('navigation_id', [414, 415])
		.select('*');
	if (!tpls.length) return;

	const dashboardUsers = await knex('user_accesses')
		.where({ navigation_id: DASHBOARD_NAV_ID, has_access: true })
		.distinct('user_uuid', 'tenant_uuid')
		.select('user_uuid', 'tenant_uuid');

	for (const u of dashboardUsers) {
		for (const tpl of tpls) {
			await grantIfMissing(knex, u, tpl);
		}
	}
}

export async function down(knex: Knex): Promise<void> {
	await knex('user_accesses')
		.where({ created_by: MIGRATION_TAG })
		.delete();

	for (const row of TEMPLATE_ROWS) {
		await knex('access_templates')
			.where({
				catalog: row.catalog,
				main_navigation: row.main_navigation,
				sub_navigation: row.sub_navigation,
			})
			.delete();
	}
}
