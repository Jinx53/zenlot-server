import { MixpanelDeletionClient } from './mixpanel-deletion.client';

describe('MixpanelDeletionClient', () => {
  const client = new MixpanelDeletionClient();
  const access = { projectToken: 'project', deletionToken: 'secret' };
  const answer = (body: unknown, status = 200) =>
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(body), { status }));
  afterEach(() => jest.restoreAllMocks());

  it('asks for one account in the given project', async () => {
    const fetchMock = answer(
      { status: 'ok', results: { task_id: 'task-1' } },
      201,
    );

    await expect(client.create(access, 'user-1')).resolves.toBe('task-1');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://mixpanel.com/api/app/data-deletions/v3.0/?token=project',
    );
    expect(init).toMatchObject({
      method: 'POST',
      headers: { Authorization: 'Bearer secret' },
    });
    expect(JSON.parse(init!.body as string)).toEqual({
      distinct_ids: ['user-1'],
      compliance_type: 'GDPR',
    });
  });

  it('reads the status of a task', async () => {
    const fetchMock = answer({ status: 'ok', results: { status: 'STARTED' } });

    await expect(client.status(access, 'a/b')).resolves.toBe('STARTED');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://mixpanel.com/api/app/data-deletions/v3.0/a%2Fb?token=project',
    );
  });

  it('reports refusals by status, without the answer', async () => {
    answer({ status: 'error', error: 'token of someone@example.test' }, 401);
    await expect(client.create(access, 'user-1')).rejects.toMatchObject({
      isAccessRejected: true,
      message: 'Mixpanel deletion request failed (401)',
    });
  });

  it.each([
    ['no task ID', { results: {} }],
    ['no results', { status: 'ok' }],
  ])('rejects an answer with %s', async (_label, body) => {
    answer(body);
    await expect(client.create(access, 'user-1')).rejects.toMatchObject({
      status: 0,
    });
  });

  it('rejects when Mixpanel is unreachable', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('offline'));
    await expect(client.status(access, 'task-1')).rejects.toMatchObject({
      status: 0,
    });
  });
});
