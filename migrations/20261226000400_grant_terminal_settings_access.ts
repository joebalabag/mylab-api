import type { Knex } from 'knex';

/**
 * Terminal-assignment feature access rows. Mirrors 20261119000100 /
 * 20260925000100: inserts the new access_templates catalogue rows and
 * backfills user_accesses for existing users on upgrade so admins and
 * managers don't lose sight of the new settings pages.
 *
 * Three new catalogue rows:
 *   - navigation_id 20: 'terminal settings' → 'all-access'
 *   - navigation_id 18: 'store settings'    → 'general'
 *   - navigation_id 19: 'store settings'    → 'terminals'
 *
 * Grant rule:
 *   - Terminal Settings (20): existing users with role in (admin, manager)
 *     get the row; cashiers and other roles are skipped. The spec denies
 *     Terminal Settings to the cashier role explicitly.
 *   - Store Settings sub-navs (18, 19): granted to anyone who already holds
 *     the existing `store settings` all-access row (nav 17). This keeps the
 *     fine-grained rows in lock-step with the legacy row on upgrade.
 *
 * Idempotent — the up() inserts skip rows that already exist (keyed by
 * catalog / main_navigation / sub_navigation for templates, and by
 * user_uuid / navigation_id for grants). down() deletes only the specific
 * three template rows this migration introduced and the grants stamped
 * with this migration's created_by.
 */

const TEMPLATE_ROWS = [
	{
		navigation_id: 20,
		catalog_id: 11,
		catalog: 'administrative',
		main_navigation: 'terminal settings',
		sub_navigation: 'all-access',
		remarks: 'Manage cashier terminals for this tenant — add / rename stations, set per-terminal printer config, and activate or retire a terminal.',
	},
	{
		navigation_id: 18,
		catalog_id: 9,
		catalog: 'administrative',
		main_navigation: 'store settings',
		sub_navigation: 'general',
		remarks: 'Edit the Company Settings → General tab: display name, address, contact info, logo, and receipt header/footer.',
	},
	{
		navigation_id: 19,
		catalog_id: 10,
		catalog: 'administrative',
		main_navigation: 'store settings',
		sub_navigation: 'terminals',
		remarks: 'Open the Company Settings → Terminals tab to view and manage this tenant\'s cashier terminals.',
	},
] as const;

const MIGRATION_TAG = 'migration:20261226000400';
const STORE_SETTINGS_NAV_ID = 17;
const TERMINAL_SETTINGS_NAV_ID = 20;
const TERMINAL_SETTINGS_ROLES = ['admin', 'manager'];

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

	// Re-read the rows we need for backfill so we pick up templates seeded
	// previously by a prior run of this migration (idempotency).
	const terminalTpl = await knex('access_templates')
		.where({ navigation_id: TERMINAL_SETTINGS_NAV_ID })
		.first();
	const subNavTpls = await knex('access_templates')
		.whereIn('navigation_id', [18, 19])
		.select('*');

	// ─── Terminal Settings: admin / manager role grants ─────────────────
	if (terminalTpl) {
		const privilegedUsers = await knex('users')
			.whereIn('role', TERMINAL_SETTINGS_ROLES)
			.where({ status: 'active' })
			.select('uuid as user_uuid', 'tenant_uuid');
		for (const u of privilegedUsers) {
			await grantIfMissing(knex, u, terminalTpl);
		}
	}

	// ─── Store Settings sub-navs: follow existing all-access row ────────
	if (subNavTpls.length) {
		const storeSettingsHolders = await knex('user_accesses')
			.where({ navigation_id: STORE_SETTINGS_NAV_ID, has_access: true })
			.distinct('user_uuid', 'tenant_uuid')
			.select('user_uuid', 'tenant_uuid');
		for (const u of storeSettingsHolders) {
			for (const tpl of subNavTpls) {
				await grantIfMissing(knex, u, tpl);
			}
		}
	}
}

export async function down(knex: Knex): Promise<void> {
	// Revoke user_accesses rows this migration inserted. The created_by
	// stamp isolates them from grants admins may have made manually with
	// the same navigation_id after rollout.
	await knex('user_accesses')
		.where({ created_by: MIGRATION_TAG })
		.delete();

	// Remove the three catalogue rows this migration introduced, keyed by
	// (catalog, main_navigation, sub_navigation) so we never touch an
	// unrelated row that happens to share a navigation_id.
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
