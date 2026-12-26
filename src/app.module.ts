import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { SubscriptionGuard } from './common/guards/subscription.guard';
import { KnexModule } from './knex/knex.module';
import { MailerModule } from './common/mailer/mailer.module';
import { HealthModule } from './app/health/health.module';
import { PresenceModule } from './app/presence/presence.module';
import { PresenceInterceptor } from './app/presence/presence.interceptor';
import { AuthModule } from './app/auth/auth.module';
import { AdminModule } from './app/admin/admin.module';
import { OwnerModule } from './app/owner/owner.module';
import { TenantModule } from './app/tenant/tenant.module';
import { UserModule } from './app/user/user.module';
import { DiscountModule } from './app/discount/discount.module';
import { ItemGroupModule } from './app/item-group/item-group.module';
import { ItemCategoryModule } from './app/item-category/item-category.module';
import { TestItemModule } from './app/test-item/test-item.module';
import { ItemPackageModule } from './app/item-package/item-package.module';
import { PatientModule } from './app/patient/patient.module';
import { PatientCaseModule } from './app/patient-case/patient-case.module';
import { PatientRequisitionModule } from './app/patient-requisition/patient-requisition.module';
import { LabReportModule } from './app/lab-report/lab-report.module';
import { DoctorModule } from './app/doctor/doctor.module';
import { PaymentModule } from './app/payment/payment.module';
import { SubscriptionPlanModule } from './app/subscription-plan/subscription-plan.module';
import { TenantSubscriptionPaymentModule } from './app/tenant-subscription-payment/tenant-subscription-payment.module';
import { TenantSubscriptionHistoryModule } from './app/tenant-subscription-history/tenant-subscription-history.module';
import { TenantTerminalModule } from './app/tenant-terminal/tenant-terminal.module';
import { ExpenseModule } from './app/expense/expense.module';
import { AccessTemplateModule } from './app/access-template/access-template.module';
import { UserAccessModule } from './app/user-access/user-access.module';
import { TenantRegistrationModule } from './app/tenant-registration/tenant-registration.module';
import { MailTestModule } from './app/mail-test/mail-test.module';
import { AiExtractionModule } from './app/ai-extraction/ai-extraction.module';
import { AnalyticsModule } from './app/analytics/analytics.module';
import { ReportsModule } from './app/reports/reports.module';
import { SetupReadinessModule } from './app/setup-readiness/setup-readiness.module';
import { OfflineSyncModule } from './app/offline-sync/offline-sync.module';
import { AuditLogModule } from './app/audit-log/audit-log.module';
import { AuditContextInterceptor } from './app/audit-log/audit-context.interceptor';

@Module({
	imports: [
		ConfigModule.forRoot({
			isGlobal: true,
			envFilePath: `.env.${process.env.NODE_ENV || 'local'}`,
		}),
		ScheduleModule.forRoot(),
		ThrottlerModule.forRoot([
			//{ name: 'default', ttl: 60_000, limit: 100 },
			// Named limiters applied per-route with @Throttle({ <name>: {...} }).
			{ name: 'login', ttl: 60_000, limit: 5 },
			// Public QR-code / token-based lab-report viewer. 60/min per IP leaves
			// legitimate recipients plenty of refresh/print room while blocking
			// token-scraping bursts.
			{ name: 'public_lab_view', ttl: 60_000, limit: 60 },
		]),
		KnexModule,
		HealthModule,
		PresenceModule,
		MailerModule,
		AuthModule,
		AdminModule,
		OwnerModule,
		TenantModule,
		UserModule,
		DiscountModule,
		ItemGroupModule,
		ItemCategoryModule,
		TestItemModule,
		ItemPackageModule,
		PatientModule,
		PatientCaseModule,
		PatientRequisitionModule,
		LabReportModule,
		DoctorModule,
		PaymentModule,
		SubscriptionPlanModule,
		TenantSubscriptionPaymentModule,
		TenantSubscriptionHistoryModule,
		TenantTerminalModule,
		ExpenseModule,
		AccessTemplateModule,
		UserAccessModule,
		TenantRegistrationModule,
		MailTestModule,
		AiExtractionModule,
		AnalyticsModule,
		ReportsModule,
		SetupReadinessModule,
		OfflineSyncModule,
		AuditLogModule,
	],
	providers: [
		{
			provide: APP_GUARD,
			useClass: SubscriptionGuard,
		},
		{
			provide: APP_INTERCEPTOR,
			useClass: PresenceInterceptor,
		},
		// AuditContextInterceptor must register BEFORE any audited mutation
		// so the AsyncLocalStorage frame covers the entire handler chain.
		// Nest executes global interceptors in the order they're listed here
		// (outer → inner), so this stays last to wrap the innermost scope.
		{
			provide: APP_INTERCEPTOR,
			useClass: AuditContextInterceptor,
		},
	],
})
export class AppModule {}
