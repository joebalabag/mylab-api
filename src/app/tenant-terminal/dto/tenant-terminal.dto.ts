import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
	IsBoolean,
	IsIn,
	IsInt,
	IsIP,
	IsNotEmpty,
	IsOptional,
	IsString,
	IsUUID,
	Max,
	MaxLength,
	Min,
} from 'class-validator';
import { DashboardQueryDTO } from '@/common/dto/dashboard-query.dto';
import { emptyToUndef, toBool } from '@/common/helpers/transform.helper';

// 'spooler' routes prints through the POS Print Helper (localhost
// relay → Windows print spooler in RAW mode). Added so USB thermal
// printers on Windows work without Zadig. See pos-print-helper/.
export const PRINTER_CONNECTIONS = ['network', 'usb', 'bluetooth', 'serial', 'spooler'] as const;
export type PrinterConnection = (typeof PRINTER_CONNECTIONS)[number];

export class CreateTenantTerminalDTO {
	@ApiProperty({
		required: false,
		format: 'uuid',
		description:
			'Tenant UUID. Required with admin token. Ignored/overridden when using a user token (auto-scoped).',
	})
	@IsOptional()
	@IsUUID()
	tenant_uuid?: string;

	@ApiProperty({
		required: false,
		example: 1,
		description: 'Terminal number, unique per tenant. Auto-assigned (next available) when omitted.',
	})
	@Transform(emptyToUndef)
	@Type(() => Number)
	@IsOptional()
	@IsInt()
	@Min(1)
	terminal_number?: number;

	@ApiProperty({ required: false, example: 'EPSON TM-T20III' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(255)
	printer_name?: string;

	@ApiProperty({ required: false, example: 'thermal_80mm' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(100)
	printer_type?: string;

	@ApiProperty({ required: false, enum: PRINTER_CONNECTIONS })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsIn(PRINTER_CONNECTIONS as unknown as string[])
	printer_connection?: PrinterConnection;

	@ApiProperty({ required: false, example: '192.168.1.50' })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsIP()
	printer_ip?: string;

	@ApiProperty({ required: false, example: 9100 })
	@Transform(emptyToUndef)
	@Type(() => Number)
	@IsOptional()
	@IsInt()
	@Min(1)
	@Max(65535)
	printer_port?: number;

	@ApiProperty({ required: false, default: 1, description: 'Number of copies to print per receipt' })
	@Transform(emptyToUndef)
	@Type(() => Number)
	@IsOptional()
	@IsInt()
	@Min(0)
	@Max(10)
	receipt_copies?: number;

	@ApiProperty({ required: false, default: false })
	@Transform(toBool)
	@IsOptional()
	@IsBoolean()
	auto_print_receipt?: boolean;

	@ApiProperty({ required: false, default: false })
	@Transform(toBool)
	@IsOptional()
	@IsBoolean()
	open_cash_drawer?: boolean;
}

export class UpdateTenantTerminalDTO {
	@ApiProperty({ required: false })
	@Transform(emptyToUndef)
	@Type(() => Number)
	@IsOptional()
	@IsInt()
	@Min(1)
	terminal_number?: number;

	@ApiProperty({ required: false })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(255)
	printer_name?: string;

	@ApiProperty({ required: false })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsString()
	@MaxLength(100)
	printer_type?: string;

	@ApiProperty({ required: false, enum: PRINTER_CONNECTIONS })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsIn(PRINTER_CONNECTIONS as unknown as string[])
	printer_connection?: PrinterConnection;

	@ApiProperty({ required: false })
	@Transform(emptyToUndef)
	@IsOptional()
	@IsIP()
	printer_ip?: string;

	@ApiProperty({ required: false })
	@Transform(emptyToUndef)
	@Type(() => Number)
	@IsOptional()
	@IsInt()
	@Min(1)
	@Max(65535)
	printer_port?: number;

	@ApiProperty({ required: false })
	@Transform(emptyToUndef)
	@Type(() => Number)
	@IsOptional()
	@IsInt()
	@Min(0)
	@Max(10)
	receipt_copies?: number;

	@ApiProperty({ required: false })
	@Transform(toBool)
	@IsOptional()
	@IsBoolean()
	auto_print_receipt?: boolean;

	@ApiProperty({ required: false })
	@Transform(toBool)
	@IsOptional()
	@IsBoolean()
	open_cash_drawer?: boolean;
}

export class SetTenantTerminalStatusDTO {
	@ApiProperty({ required: true, enum: ['active', 'inactive'] })
	@IsNotEmpty()
	@IsIn(['active', 'inactive'])
	status!: 'active' | 'inactive';
}

export class TenantTerminalDashboardQueryDTO extends DashboardQueryDTO {
	@ApiProperty({ required: false, format: 'uuid', description: 'Filter to a specific tenant (admin only)' })
	@IsOptional()
	@IsUUID()
	tenant_uuid?: string;
}
