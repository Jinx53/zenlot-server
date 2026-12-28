import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { UserController } from './user.controller';
import { UserService } from './user.service';

describe('UserController', () => {
  let controller: UserController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [UserController],
      providers: [
        { provide: ConfigService, useValue: {} },
        {
          provide: UserService,
          useValue: {},
        },
      ],
    }).compile();

    controller = module.get<UserController>(UserController);
  });

  it('does not allow writing another user’s trade preferences, even for admin', () => {
    expect(() =>
      controller.updateTradePreferences(
        'other',
        { expectedProfileRevision: 0, stopLoss: [] },
        { user: { id: 'me', role: 'admin' } } as never,
      ),
    ).toThrow(ForbiddenException);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
