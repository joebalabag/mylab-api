import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { createTestApp } from './utils/create-app';
import { getKnex, resetTables, seedAdmin, seedTenant, seedUser } from './utils/db';
import { loginAsAdmin, loginAsUser } from './utils/login';

// URL matches what /api/ai-extraction/receipt would return.
const FAKE_ATTACHMENT_URL = '/public/uploads/ai-extraction/receipts/2026/07/deadbeef.png';

describe('Tenant Subscription Payment (e2e)', () => {
	let app: INestApplication;
	let adminToken: string;
	let userToken: string;
	let tenant: { uuid: string; store_code: string; display_name: string };
	let otherTenant: { uuid: string; store_code: string; display_name: string };
	let planUuid: string;

	async function createPlan(overrides: any = {}) {
		const res = await request(app.getHttpServer())
			.post('/api/subscription-plan/create')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				code: overrides.code ?? 'BASIC-30',
				name: overrides.name ?? 'Basic Monthly',
				price: overrides.price ?? 199,
				days_duration: overrides.days_duration ?? 30,
				features: overrides.features ?? '- 1 store',
				days_warning_for_near_expiry: overrides.days_warning_for_near_expiry ?? 5,
			});
		return res.body.response.uuid as string;
	}

	beforeAll(async () => {
		app = await createTestApp();
		await resetTables(app);
		await seedAdmin(app);
		adminToken = await loginAsAdmin(app);

		tenant = await seedTenant(app, { store_code: 'TSP-01', display_name: 'Sub Store' });
		otherTenant = await seedTenant(app, { store_code: 'TSP-02', display_name: 'Other Sub Store' });

		const u = await seedUser(app, tenant.uuid, { username: 'tsp-user' });
		userToken = await loginAsUser(app, u.username, u.password);

		planUuid = await createPlan();
	});

	afterAll(async () => {
		await app.close();
	});

	const withAdmin = (req: request.Test) => req.set('Authorization', `Bearer ${adminToken}`);
	const withUser = (req: request.Test) => req.set('Authorization', `Bearer ${userToken}`);

	describe('POST /upload', () => {
		it('user token: JSON body, amount_paid + attachment_url stored, tenant auto-scoped', async () => {
			const res = await withUser(
				request(app.getHttpServer()).post('/api/tenant-subscription-payment/upload')
			).send({
				subscription_plan_uuid: planUuid,
				amount_paid: 199,
				payment_attachment_url: FAKE_ATTACHMENT_URL,
				payment_reference_number: 'REF-12345',
				payee_account_number: '1234-5678',
				payment_method: 'ewallet',
				payment_method_name: 'GCash',
				payment_datetime: '2026-07-03T10:15:00+08:00',
				ai_extraction: {
					payment_reference_number: 'REF-12345',
					amount_paid: 199,
					confidence: 0.87,
				},
			});

			expect(res.status).toBe(200);
			expect(res.body.response.tenant_uuid).toBe(tenant.uuid);
			expect(res.body.response.payment_status).toBe('pending');
			expect(res.body.response.subscription_plan_code).toBe('BASIC-30');
			expect(res.body.response.subscription_days).toBe(30);
			expect(Number(res.body.response.subscription_plan_amount)).toBe(199);
			expect(Number(res.body.response.amount_paid)).toBe(199);
			expect(res.body.response.payment_attachment_file).toBe(FAKE_ATTACHMENT_URL);
			expect(res.body.response.ai_extraction).toEqual(
				expect.objectContaining({ payment_reference_number: 'REF-12345', amount_paid: 199 })
			);
		});

		it('unknown plan → 400', async () => {
			const res = await withUser(
				request(app.getHttpServer()).post('/api/tenant-subscription-payment/upload')
			).send({
				subscription_plan_uuid: '00000000-0000-0000-0000-000000000000',
				amount_paid: 100,
			});
			expect(res.status).toBe(400);
			expect(res.body.message).toMatch(/plan/i);
		});

		it('missing amount_paid → 400', async () => {
			const res = await withUser(
				request(app.getHttpServer()).post('/api/tenant-subscription-payment/upload')
			).send({ subscription_plan_uuid: planUuid });
			expect(res.status).toBe(400);
		});

		it('user cannot spoof another tenant', async () => {
			const res = await withUser(
				request(app.getHttpServer()).post('/api/tenant-subscription-payment/upload')
			).send({
				tenant_uuid: otherTenant.uuid,
				subscription_plan_uuid: planUuid,
				amount_paid: 199,
			});
			expect(res.status).toBe(200);
			expect(res.body.response.tenant_uuid).toBe(tenant.uuid);
		});
	});

	describe('Approve → activates subscription', () => {
		let paymentUuid: string;

		beforeEach(async () => {
			const up = await withUser(
				request(app.getHttpServer()).post('/api/tenant-subscription-payment/upload')
			).send({
				subscription_plan_uuid: planUuid,
				amount_paid: 199,
				payment_reference_number: 'REF-APP',
			});
			paymentUuid = up.body.response.uuid;
		});

		it('PATCH /approve — user token → 403', async () => {
			const res = await withUser(
				request(app.getHttpServer()).patch(`/api/tenant-subscription-payment/approve/${paymentUuid}`)
			).send({});
			expect(res.status).toBe(403);
		});

		it('PATCH /approve — admin: sets tenants.current_*, writes history, patches payment', async () => {
			const start = '2026-07-03T00:00:00+08:00';
			const res = await withAdmin(
				request(app.getHttpServer()).patch(`/api/tenant-subscription-payment/approve/${paymentUuid}`)
			).send({ subscription_start: start });
			expect(res.status).toBe(200);
			expect(res.body.response.payment_status).toBe('approved');
			expect(res.body.response.payment_approved_datetime).toBeTruthy();

			const k = getKnex(app);
			const t = await k('tenants').where({ uuid: tenant.uuid }).first();
			expect(t.current_subscription_plan_uuid).toBe(planUuid);
			expect(t.current_subscription_days).toBe(30);
			expect(t.current_subscription_expiry_warning_days).toBe(5);
			expect(Number(t.current_subscription_plan_amount)).toBe(199);
			expect(new Date(t.current_subscription_start).getTime()).toBe(new Date(start).getTime());
			const expectedEnd = new Date(start);
			expectedEnd.setDate(expectedEnd.getDate() + 30);
			expect(new Date(t.current_subscription_expiry).getTime()).toBe(expectedEnd.getTime());

			const history = await k('tenant_subscription_history').where({ tenant_uuid: tenant.uuid, status: 'active' });
			expect(history.length).toBe(1);
			expect(history[0].subscription_plan_code).toBe('BASIC-30');
			expect(history[0].activated_by_payment_uuid).toBe(paymentUuid);
		});

		it('PATCH /approve — approving a second payment expires prior history row', async () => {
			await withAdmin(
				request(app.getHttpServer()).patch(`/api/tenant-subscription-payment/approve/${paymentUuid}`)
			).send({});

			const up2 = await withUser(
				request(app.getHttpServer()).post('/api/tenant-subscription-payment/upload')
			).send({ subscription_plan_uuid: planUuid, amount_paid: 199 });
			const second = up2.body.response.uuid;

			await withAdmin(
				request(app.getHttpServer()).patch(`/api/tenant-subscription-payment/approve/${second}`)
			).send({});

			const k = getKnex(app);
			const rows = await k('tenant_subscription_history').where({ tenant_uuid: tenant.uuid });
			const active = rows.filter((r: any) => r.status === 'active');
			const expired = rows.filter((r: any) => r.status === 'expired');
			expect(active.length).toBe(1);
			expect(active[0].activated_by_payment_uuid).toBe(second);
			expect(expired.length).toBeGreaterThanOrEqual(1);
		});

		it('PATCH /approve — cannot re-approve a non-pending payment', async () => {
			await withAdmin(
				request(app.getHttpServer()).patch(`/api/tenant-subscription-payment/approve/${paymentUuid}`)
			).send({});
			const res = await withAdmin(
				request(app.getHttpServer()).patch(`/api/tenant-subscription-payment/approve/${paymentUuid}`)
			).send({});
			expect(res.status).toBe(400);
			expect(res.body.message).toMatch(/already/i);
		});
	});

	describe('Reject', () => {
		it('PATCH /reject — admin', async () => {
			const up = await withUser(
				request(app.getHttpServer()).post('/api/tenant-subscription-payment/upload')
			).send({ subscription_plan_uuid: planUuid, amount_paid: 199 });
			const uuid = up.body.response.uuid;

			const res = await withAdmin(
				request(app.getHttpServer()).patch(`/api/tenant-subscription-payment/reject/${uuid}`)
			).send({ rejection_reason: 'reference # not readable' });
			expect(res.status).toBe(200);
			expect(res.body.response.payment_status).toBe('rejected');
			expect(res.body.response.rejection_reason).toMatch(/not readable/);
		});

		it('PATCH /reject — user token → 403', async () => {
			const up = await withUser(
				request(app.getHttpServer()).post('/api/tenant-subscription-payment/upload')
			).send({ subscription_plan_uuid: planUuid, amount_paid: 199 });

			const res = await withUser(
				request(app.getHttpServer()).patch(`/api/tenant-subscription-payment/reject/${up.body.response.uuid}`)
			).send({ rejection_reason: 'nope' });
			expect(res.status).toBe(403);
		});
	});

	describe('Dashboard', () => {
		it('user auto-scoped to own tenant', async () => {
			const res = await withUser(request(app.getHttpServer()).get('/api/tenant-subscription-payment/dashboard'));
			expect(res.status).toBe(200);
			expect(res.body.response.results.every((r: any) => r.tenant_uuid === tenant.uuid)).toBe(true);
		});

		it('admin can filter by payment_status', async () => {
			const res = await withAdmin(
				request(app.getHttpServer())
					.get('/api/tenant-subscription-payment/dashboard')
					.query({ payment_status: 'pending' })
			);
			expect(res.status).toBe(200);
			expect(res.body.response.results.every((r: any) => r.payment_status === 'pending')).toBe(true);
		});
	});

	describe('POST /record-group (v2.1 group renewal)', () => {
		let groupPlanUuid: string;
		let groupPlanAlt: string;
		let secondTenant: { uuid: string; store_code: string; display_name: string };
		let thirdTenant: { uuid: string; store_code: string; display_name: string };
		let fourthTenant: { uuid: string; store_code: string; display_name: string };

		const groupUrl = '/api/tenant-subscription-payment/record-group';

		/**
		 * Minimal foundation so a tenant has current_subscription_plan_uuid set.
		 * Uploads a plan payment as the given tenant's user and approves it as admin.
		 * Returns the payment uuid.
		 *
		 * For the primary `tenant` we have `userToken`; for secondary tenants we
		 * seed a scoped user on the fly and get a token for them.
		 */
		async function activateRenewalFoundation(
			tenantUuid: string,
			planUuid: string,
			amount: number,
			tokenOverride?: string,
		) {
			let token = tokenOverride;
			if (!token) {
				if (tenantUuid === tenant.uuid) {
					token = userToken;
				} else {
					// Seed a cashier scoped to this tenant and log in.
					const uname = `tsp-group-${tenantUuid.slice(0, 8)}`;
					const u = await seedUser(app, tenantUuid, { username: uname });
					token = await loginAsUser(app, u.username, u.password);
				}
			}

			const up = await request(app.getHttpServer())
				.post('/api/tenant-subscription-payment/upload')
				.set('Authorization', `Bearer ${token}`)
				.send({ subscription_plan_uuid: planUuid, amount_paid: amount });
			if (up.status !== 200) {
				throw new Error(`activateRenewalFoundation upload failed (${up.status}): ${JSON.stringify(up.body)}`);
			}
			const paymentUuid = up.body.response.uuid;

			const ap = await withAdmin(
				request(app.getHttpServer()).patch(`/api/tenant-subscription-payment/approve/${paymentUuid}`)
			).send({});
			if (ap.status !== 200) {
				throw new Error(`activateRenewalFoundation approve failed (${ap.status}): ${JSON.stringify(ap.body)}`);
			}
			return paymentUuid;
		}

		beforeAll(async () => {
			groupPlanUuid = await createPlan({ code: 'GRP-30', name: 'Group Monthly', price: 199, days_duration: 30 });
			groupPlanAlt = await createPlan({ code: 'GRP-60', name: 'Group Bimonthly', price: 349, days_duration: 60 });

			secondTenant = await seedTenant(app, { store_code: 'TSP-G1', display_name: 'JGN Hinigaran' });
			thirdTenant = await seedTenant(app, { store_code: 'TSP-G2', display_name: 'JGN Bago' });
			fourthTenant = await seedTenant(app, { store_code: 'TSP-G3', display_name: 'JGN Silay' });
		});

		beforeEach(async () => {
			// Wipe payments + history + reset subscription snapshots so each test starts clean.
			const k = getKnex(app);
			await k('tenant_subscription_payments').del();
			await k('tenant_subscription_history').del();
			await k('tenants').update({
				current_subscription_plan_uuid: null,
				current_subscription_days: null,
				current_subscription_start: null,
				current_subscription_expiry: null,
				current_subscription_expiry_warning_days: null,
				current_subscription_plan_amount: 0,
			});
		});

		it('N=1 — no override → bookkeeping-only, expiry unchanged', async () => {
			await activateRenewalFoundation(tenant.uuid, groupPlanUuid, 199);
			const k = getKnex(app);
			const before = await k('tenants').where({ uuid: tenant.uuid }).first();
			const expiryBefore = before.current_subscription_expiry;
			const historyBefore = await k('tenant_subscription_history').where({ tenant_uuid: tenant.uuid });

			const res = await withAdmin(
				request(app.getHttpServer()).post(groupUrl),
			).send({
				tenant_uuids: [tenant.uuid],
				allocations: [{ tenant_uuid: tenant.uuid, amount_paid: 199 }],
				total_amount_paid: 199,
				payment_reference_number: 'GRP-N1-NOOVR',
			});

			expect(res.status).toBe(200);
			expect(res.body.response.results.length).toBe(1);
			const r0 = res.body.response.results[0];
			expect(r0.tenant_uuid).toBe(tenant.uuid);
			expect(r0.activation_mode).toBe('logged');
			expect(r0.payment.payment_group_uuid).toBeTruthy();
			expect(r0.payment.payment_group_uuid).toBe(res.body.response.payment_group_uuid);
			expect(r0.payment.payment_status).toBe('approved');
			expect(r0.payment.payment_category).toBe('renewal');
			expect(Number(r0.payment.amount_paid)).toBe(199);

			const after = await k('tenants').where({ uuid: tenant.uuid }).first();
			expect(new Date(after.current_subscription_expiry).getTime()).toBe(new Date(expiryBefore).getTime());

			const historyAfter = await k('tenant_subscription_history').where({ tenant_uuid: tenant.uuid });
			// No NEW history row added by the group endpoint — only the one from
			// activateRenewalFoundation remains.
			expect(historyAfter.length).toBe(historyBefore.length);
		});

		it('N=1 — subscription_end override → renewed, expiry updated', async () => {
			await activateRenewalFoundation(tenant.uuid, groupPlanUuid, 199);
			const k = getKnex(app);

			const d = new Date();
			d.setDate(d.getDate() + 120);
			const overrideDate = d.toISOString().slice(0, 10);

			const res = await withAdmin(
				request(app.getHttpServer()).post(groupUrl),
			).send({
				tenant_uuids: [tenant.uuid],
				allocations: [{ tenant_uuid: tenant.uuid, amount_paid: 199, subscription_end: overrideDate }],
				total_amount_paid: 199,
				payment_reference_number: 'GRP-N1-OVR',
			});

			expect(res.status).toBe(200);
			const r0 = res.body.response.results[0];
			expect(r0.activation_mode).toBe('renewed');
			expect(r0.payment.payment_status).toBe('approved');
			expect(r0.payment.payment_group_uuid).toBeTruthy();

			const t = await k('tenants').where({ uuid: tenant.uuid }).first();
			expect(new Date(t.current_subscription_expiry).toISOString().slice(0, 10)).toBe(overrideDate);

			// A new history row should exist for this renewal.
			const history = await k('tenant_subscription_history')
				.where({ tenant_uuid: tenant.uuid })
				.orderBy('created_at', 'desc');
			expect(history.length).toBeGreaterThanOrEqual(2);
			const active = history.filter((h: any) => h.status === 'active');
			expect(active.length).toBe(1);
		});

		it('N=4 — all no-override → 4 rows, shared payment_group_uuid, all logged, expiries unchanged', async () => {
			const tenants = [tenant, secondTenant, thirdTenant, fourthTenant];
			for (const t of tenants) {
				await activateRenewalFoundation(t.uuid, groupPlanUuid, 199);
			}
			const k = getKnex(app);
			const expiriesBefore = new Map<string, any>();
			for (const t of tenants) {
				const row = await k('tenants').where({ uuid: t.uuid }).first();
				expiriesBefore.set(t.uuid, row.current_subscription_expiry);
			}

			const res = await withAdmin(
				request(app.getHttpServer()).post(groupUrl),
			).send({
				tenant_uuids: tenants.map((t) => t.uuid),
				allocations: tenants.map((t) => ({ tenant_uuid: t.uuid, amount_paid: 199 })),
				total_amount_paid: 796,
				payment_reference_number: 'GRP-N4-ALL-LOGGED',
			});

			expect(res.status).toBe(200);
			expect(res.body.response.results.length).toBe(4);

			const groupUuid = res.body.response.payment_group_uuid;
			expect(groupUuid).toBeTruthy();

			for (const r of res.body.response.results) {
				expect(r.activation_mode).toBe('logged');
				expect(r.payment.payment_group_uuid).toBe(groupUuid);
				expect(r.payment.payment_status).toBe('approved');
			}

			// Each tenant's expiry unchanged.
			for (const t of tenants) {
				const row = await k('tenants').where({ uuid: t.uuid }).first();
				expect(new Date(row.current_subscription_expiry).getTime())
					.toBe(new Date(expiriesBefore.get(t.uuid)).getTime());
			}

			// Four payment rows exist, all sharing the same group uuid.
			const grouped = await k('tenant_subscription_payments')
				.where({ payment_group_uuid: groupUuid });
			expect(grouped.length).toBe(4);
		});

		it('N=2 — mixed modes: one override (renewed), one no-override (logged)', async () => {
			await activateRenewalFoundation(tenant.uuid, groupPlanUuid, 199);
			await activateRenewalFoundation(secondTenant.uuid, groupPlanUuid, 199);
			const k = getKnex(app);
			const expiryBeforeA = (await k('tenants').where({ uuid: tenant.uuid }).first()).current_subscription_expiry;
			const expiryBeforeB = (await k('tenants').where({ uuid: secondTenant.uuid }).first()).current_subscription_expiry;

			const d = new Date();
			d.setDate(d.getDate() + 90);
			const overrideDate = d.toISOString().slice(0, 10);

			const res = await withAdmin(
				request(app.getHttpServer()).post(groupUrl),
			).send({
				tenant_uuids: [tenant.uuid, secondTenant.uuid],
				allocations: [
					{ tenant_uuid: tenant.uuid, amount_paid: 199, subscription_end: overrideDate },
					{ tenant_uuid: secondTenant.uuid, amount_paid: 199 },
				],
				total_amount_paid: 398,
				payment_reference_number: 'GRP-N2-MIX',
			});

			expect(res.status).toBe(200);
			const groupUuid = res.body.response.payment_group_uuid;
			expect(groupUuid).toBeTruthy();
			expect(res.body.response.results.length).toBe(2);

			const byTenant = new Map<string, any>();
			for (const r of res.body.response.results) byTenant.set(r.tenant_uuid, r);

			expect(byTenant.get(tenant.uuid).activation_mode).toBe('renewed');
			expect(byTenant.get(secondTenant.uuid).activation_mode).toBe('logged');
			expect(byTenant.get(tenant.uuid).payment.payment_group_uuid).toBe(groupUuid);
			expect(byTenant.get(secondTenant.uuid).payment.payment_group_uuid).toBe(groupUuid);

			// Tenant A expiry changed to override; tenant B unchanged.
			const afterA = await k('tenants').where({ uuid: tenant.uuid }).first();
			const afterB = await k('tenants').where({ uuid: secondTenant.uuid }).first();
			expect(new Date(afterA.current_subscription_expiry).toISOString().slice(0, 10)).toBe(overrideDate);
			expect(new Date(afterB.current_subscription_expiry).getTime())
				.toBe(new Date(expiryBeforeB).getTime());
			expect(new Date(afterA.current_subscription_expiry).getTime())
				.not.toBe(new Date(expiryBeforeA).getTime());
		});

		it('Allocation sum mismatch → 400 allocation_mismatch, zero rows persisted', async () => {
			await activateRenewalFoundation(tenant.uuid, groupPlanUuid, 199);
			await activateRenewalFoundation(secondTenant.uuid, groupPlanUuid, 199);
			const k = getKnex(app);
			const paymentsBefore = await k('tenant_subscription_payments').count<{ count: string }[]>('* as count');
			const beforeCount = Number(paymentsBefore[0].count);

			const res = await withAdmin(
				request(app.getHttpServer()).post(groupUrl),
			).send({
				tenant_uuids: [tenant.uuid, secondTenant.uuid],
				allocations: [
					{ tenant_uuid: tenant.uuid, amount_paid: 199 },
					{ tenant_uuid: secondTenant.uuid, amount_paid: 201 },
				],
				total_amount_paid: 500, // mismatch: 199 + 201 = 400, not 500
				payment_reference_number: 'GRP-MISMATCH',
			});

			expect(res.status).toBe(400);
			expect(res.body.reason).toBe('allocation_mismatch');

			const paymentsAfter = await k('tenant_subscription_payments').count<{ count: string }[]>('* as count');
			expect(Number(paymentsAfter[0].count)).toBe(beforeCount);
		});

		it('Pending payment exists → 400 pending_payment_exists, blocking_tenant_uuid set, zero rows', async () => {
			await activateRenewalFoundation(tenant.uuid, groupPlanUuid, 199);
			await activateRenewalFoundation(secondTenant.uuid, groupPlanUuid, 199);
			// Create a pending (not-approved) payment for `tenant`.
			const pending = await withUser(
				request(app.getHttpServer()).post('/api/tenant-subscription-payment/upload')
			).send({ subscription_plan_uuid: groupPlanUuid, amount_paid: 199 });
			expect(pending.status).toBe(200);

			const k = getKnex(app);
			const before = await k('tenant_subscription_payments').count<{ count: string }[]>('* as count');
			const beforeCount = Number(before[0].count);

			const res = await withAdmin(
				request(app.getHttpServer()).post(groupUrl),
			).send({
				tenant_uuids: [tenant.uuid, secondTenant.uuid],
				allocations: [
					{ tenant_uuid: tenant.uuid, amount_paid: 199 },
					{ tenant_uuid: secondTenant.uuid, amount_paid: 199 },
				],
				total_amount_paid: 398,
				payment_reference_number: 'GRP-PENDING',
			});

			expect(res.status).toBe(400);
			expect(res.body.reason).toBe('pending_payment_exists');
			expect(res.body.blocking_tenant_uuid).toBe(tenant.uuid);

			// No NEW rows (count equals pre-call count — pending row is already counted).
			const after = await k('tenant_subscription_payments').count<{ count: string }[]>('* as count');
			expect(Number(after[0].count)).toBe(beforeCount);
		});

		it('Tenant has no current_subscription_plan_uuid → 400 tenant_no_current_plan', async () => {
			// Activate foundation on `tenant` only; `secondTenant` has no current plan.
			await activateRenewalFoundation(tenant.uuid, groupPlanUuid, 199);
			const k = getKnex(app);
			const before = await k('tenant_subscription_payments').count<{ count: string }[]>('* as count');
			const beforeCount = Number(before[0].count);

			const res = await withAdmin(
				request(app.getHttpServer()).post(groupUrl),
			).send({
				tenant_uuids: [tenant.uuid, secondTenant.uuid],
				allocations: [
					{ tenant_uuid: tenant.uuid, amount_paid: 199 },
					{ tenant_uuid: secondTenant.uuid, amount_paid: 199 },
				],
				total_amount_paid: 398,
				payment_reference_number: 'GRP-NO-PLAN',
			});

			expect(res.status).toBe(400);
			expect(res.body.reason).toBe('tenant_no_current_plan');
			expect(res.body.blocking_tenant_uuid).toBe(secondTenant.uuid);

			const after = await k('tenant_subscription_payments').count<{ count: string }[]>('* as count');
			expect(Number(after[0].count)).toBe(beforeCount);
		});

		it('Override ≤ current expiry → 400 override_invalid, blocking_tenant_uuid set', async () => {
			await activateRenewalFoundation(tenant.uuid, groupPlanUuid, 199);
			const k = getKnex(app);
			const before = await k('tenant_subscription_payments').count<{ count: string }[]>('* as count');
			const beforeCount = Number(before[0].count);

			// Yesterday — guaranteed <= today <= current expiry.
			const d = new Date();
			d.setDate(d.getDate() - 1);
			const yesterday = d.toISOString().slice(0, 10);

			const res = await withAdmin(
				request(app.getHttpServer()).post(groupUrl),
			).send({
				tenant_uuids: [tenant.uuid],
				allocations: [{ tenant_uuid: tenant.uuid, amount_paid: 199, subscription_end: yesterday }],
				total_amount_paid: 199,
				payment_reference_number: 'GRP-OVERRIDE-INVALID',
			});

			expect(res.status).toBe(400);
			expect(res.body.reason).toBe('override_invalid');
			expect(res.body.blocking_tenant_uuid).toBe(tenant.uuid);

			const after = await k('tenant_subscription_payments').count<{ count: string }[]>('* as count');
			// Transactional rollback — no row persisted.
			expect(Number(after[0].count)).toBe(beforeCount);
		});

		it('Duplicate tenant_uuids → 400 tenant_duplicate, zero rows', async () => {
			await activateRenewalFoundation(tenant.uuid, groupPlanUuid, 199);
			const k = getKnex(app);
			const before = await k('tenant_subscription_payments').count<{ count: string }[]>('* as count');
			const beforeCount = Number(before[0].count);

			const res = await withAdmin(
				request(app.getHttpServer()).post(groupUrl),
			).send({
				tenant_uuids: [tenant.uuid, tenant.uuid],
				allocations: [
					{ tenant_uuid: tenant.uuid, amount_paid: 199 },
					{ tenant_uuid: tenant.uuid, amount_paid: 199 },
				],
				total_amount_paid: 398,
				payment_reference_number: 'GRP-DUPLICATE',
			});

			expect(res.status).toBe(400);
			expect(res.body.reason).toBe('tenant_duplicate');

			const after = await k('tenant_subscription_payments').count<{ count: string }[]>('* as count');
			expect(Number(after[0].count)).toBe(beforeCount);
		});

		it('User token → 403', async () => {
			await activateRenewalFoundation(tenant.uuid, groupPlanUuid, 199);

			const res = await withUser(
				request(app.getHttpServer()).post(groupUrl),
			).send({
				tenant_uuids: [tenant.uuid],
				allocations: [{ tenant_uuid: tenant.uuid, amount_paid: 199 }],
				total_amount_paid: 199,
				payment_reference_number: 'GRP-USER-FORBIDDEN',
			});

			expect(res.status).toBe(403);
		});
	});
});
