import type { Knex } from 'knex';

/**
 * Backfill grants for the new Census report (navigation_id 413, added in seed
 * 04_seed_access_templates). Mirrors 20260925000100_grant_report_access_rows
 * so existing tenants' dashboard users get the new report row on upgrade
 * without having to re-run the seed and without silently locking anyone out.
 *
 * Rule: grant navigation_id 413 to any user who already has the Dashboard
 * grant (navigation_id 300). Idempotent — skips users who already have 413.
 */
const CENSUS_NAV_ID = 413;

export async function up(knex: Knex): Promise<void> {
	const template = await knex('access_templates')
		.where({ navigation_id: CENSUS_NAV_ID })
		.first();
	if (!template) return; // seed hasn't been run yet — nothing to grant.

	const dashboardUsers = await knex('user_accesses')
		.where({ navigation_id: 300, has_access: true })
		.distinct('user_uuid', 'tenant_uuid')
		.select('user_uuid', 'tenant_uuid');

	for (const u of dashboardUsers) {
		const existing = await knex('user_accesses')
			.where({ user_uuid: u.user_uuid, navigation_id: CENSUS_NAV_ID })
			.first('uuid');
		if (existing) continue;
		await knex('user_accesses').insert({
			tenant_uuid: u.tenant_uuid,
			user_uuid: u.user_uuid,
			navigation_id: template.navigation_id,
			catalog_id: template.catalog_id,
			catalog: template.catalog,
			main_navigation: template.main_navigation,
			sub_navigation: template.sub_navigation,
			remarks: template.remarks ?? null,
			has_access: true,
			created_by: 'migration:20261119000100',
		});
	}
}

export async function down(knex: Knex): Promise<void> {
	await knex('user_accesses')
		.where({ created_by: 'migration:20261119000100' })
		.delete();
}
