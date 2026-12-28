import { validate } from 'class-validator';
import { UpdateNotificationPreferenceDto } from './update-notification-preference.dto';

describe('reminderMinute validation', () => {
  it.each([0, 37, 59])('accepts minute %i', async (reminderMinute) => {
    const dto = Object.assign(new UpdateNotificationPreferenceDto(), {
      reminderMinute,
    });
    expect(await validate(dto)).toEqual([]);
  });
  it.each([-1, 60, 0.5, '37', null])(
    'rejects minute %s',
    async (reminderMinute) => {
      const dto = Object.assign(new UpdateNotificationPreferenceDto(), {
        reminderMinute,
      });
      const errors = await validate(dto);
      expect(errors.map((error) => error.property)).toContain('reminderMinute');
    },
  );
  it('accepts old clients without the new field', async () => {
    const dto = Object.assign(new UpdateNotificationPreferenceDto(), {
      reminderHour: 20,
    });
    expect(await validate(dto)).toEqual([]);
  });
});
