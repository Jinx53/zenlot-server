import { validate } from 'class-validator';
import { UpdateNotificationPreferenceDto } from './update-notification-preference.dto';

describe('reminderMinute validation', () => {
  it.each([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55])(
    'accepts minute %i',
    async (reminderMinute) => {
      const dto = Object.assign(new UpdateNotificationPreferenceDto(), {
        reminderMinute,
      });
      expect(await validate(dto)).toEqual([]);
    },
  );
  it.each([-1, 1, 4, 37, 56, 59, 60, 0.5, '35', null])(
    'rejects minute %s',
    async (reminderMinute) => {
      const dto = Object.assign(new UpdateNotificationPreferenceDto(), {
        reminderMinute,
      });
      const errors = await validate(dto);
      expect(errors.map((error) => error.property)).toContain('reminderMinute');
    },
  );
  it.each([-1, 24, 1.5, '20', null])(
    'rejects invalid explicit hour %s before writing the non-null column',
    async (reminderHour) => {
      const dto = Object.assign(new UpdateNotificationPreferenceDto(), {
        reminderHour,
      });
      expect((await validate(dto)).map((error) => error.property)).toContain(
        'reminderHour',
      );
    },
  );
  it('accepts old clients without the new field', async () => {
    const dto = Object.assign(new UpdateNotificationPreferenceDto(), {
      reminderHour: 20,
    });
    expect(await validate(dto)).toEqual([]);
  });
});

describe('announcement consent validation', () => {
  it.each(['announcements', 'announcementPushEnabled'])(
    'allows omission and booleans but rejects explicit null and strings for %s',
    async (key) => {
      for (const valid of [true, false, undefined]) {
        const dto = Object.assign(new UpdateNotificationPreferenceDto(), {
          [key]: valid,
        });
        expect(await validate(dto)).toEqual([]);
      }
      for (const invalid of [null, 'true', 1]) {
        const dto = Object.assign(new UpdateNotificationPreferenceDto(), {
          [key]: invalid,
        });
        expect((await validate(dto)).map((error) => error.property)).toContain(
          key,
        );
      }
    },
  );
});
