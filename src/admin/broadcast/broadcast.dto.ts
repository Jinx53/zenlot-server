import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  ValidationArguments,
} from 'class-validator';
import {
  BROADCAST_ENVIRONMENTS,
  BroadcastEnvironment,
} from './broadcast-config';

export const BROADCAST_CHANNELS = ['inbox', 'inboxAndPush'] as const;
export type BroadcastChannel = (typeof BROADCAST_CHANNELS)[number];

@ValidatorConstraint({ name: 'isPrintableAnnouncement', async: false })
class PrintableAnnouncement implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    if (typeof value !== 'string') return false;
    const allowLineBreak = args.constraints[0] === true;
    return Array.from(value).every((char) => {
      const point = char.codePointAt(0) ?? 0;
      return (
        (allowLineBreak && point === 10) ||
        (point >= 32 && !(point >= 127 && point <= 159))
      );
    });
  }
  defaultMessage(): string {
    return 'Announcement text must not contain control characters';
  }
}

export class BroadcastEnvironmentDto {
  @IsIn(BROADCAST_ENVIRONMENTS)
  environment: BroadcastEnvironment;
}

export class BroadcastPreviewDto extends BroadcastEnvironmentDto {
  @IsUUID('4')
  requestId: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  @Validate(PrintableAnnouncement, [false])
  title: string;

  @IsString()
  @MinLength(1)
  @MaxLength(500)
  @Validate(PrintableAnnouncement, [true])
  body: string;

  @IsIn(BROADCAST_CHANNELS)
  channel: BroadcastChannel;

  @IsOptional()
  @IsIn(['all', 'test'])
  audience?: 'all' | 'test';

  @IsOptional()
  @IsUUID()
  testRecipientId?: string;

  // The dashboard converts local date/time to an explicit UTC instant.
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/)
  scheduledAt?: string;
}

export class BroadcastConfirmDto extends BroadcastEnvironmentDto {
  @IsInt()
  @Min(1)
  @Max(5000)
  expectedCount: number;

  @IsString()
  @MaxLength(40)
  confirmation: string;
}
