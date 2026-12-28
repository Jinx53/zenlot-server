import { LoopsContactClient } from './loops-contact.client';
import { MarketingConfig } from './marketing-config';

describe('Loops contact provider transport', () => {
  const client = new LoopsContactClient();
  const config: MarketingConfig = {
    apiKey: 'synthetic-test-only',
    environment: 'staging',
    productList: 'staging-test-product',
    tipsList: 'staging-test-tips',
    testUserIds: ['11111111-1111-4111-8111-111111111111'],
    testMode: true,
  };
  afterEach(() => jest.restoreAllMocks());
  it('routes synthetic QA only to the fixed internal mock with no live fallback', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('[]'));
    expect(
      await client.find(
        config,
        'userId',
        'zenlot-staging:11111111-1111-4111-8111-111111111111',
      ),
    ).toBeNull();
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://zenlot-loops-mock:8787/api/v1/contacts/find?userId=zenlot-staging%3A11111111-1111-4111-8111-111111111111',
    );
    fetchMock.mockRejectedValueOnce(new Error('synthetic mock offline'));
    await expect(
      client.find(config, 'email', 'synthetic@example.invalid'),
    ).rejects.toThrow('Marketing provider request failed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(
      client.find(
        { ...config, environment: 'production' },
        'email',
        'synthetic@example.invalid',
      ),
    ).rejects.toThrow('Marketing provider request failed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
