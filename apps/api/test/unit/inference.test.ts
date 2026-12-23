import { expect, it, vi } from 'vitest';
import { supportConfig } from '../../src/config.ts';
import {
  createInference,
  safeQuestion,
  type Trace,
} from '../../src/support/inference.ts';
import { answer, intentFor } from '../../src/support/answer.ts';
import { definitions, bindTools } from '../../src/support/tools.ts';
import {
  aiEnv,
  call,
  planning,
  selection,
  statusPlan,
} from '../support/provider.ts';
import { facts } from '../support/facts.ts';

const stage = facts('ACCEPTED', 500);
const question = 'Has someone collected my food yet?';
const configuration = supportConfig({
  ...aiEnv,
  SUPPORT_AI_CONCURRENCY: '1',
  SUPPORT_AI_DEADLINE_MS: '500',
  SUPPORT_AI_COOLDOWN_MS: '1000',
  GROQ_MODEL: 'openai/gpt-oss-20b',
});
function fixture(...responses: unknown[]) {
  const bodies: string[] = [];
  const traces: Trace[] = [];
  const ai = createInference(configuration, {
    observe: (t) => traces.push(t),
    send: async (url, init) => {
      expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
      bodies.push(String(init?.body));
      const response = responses.shift();
      if (response instanceof Error) throw response;
      if (response instanceof Response) return response;
      return Response.json(response);
    },
  });
  async function ask(q = question) {
    const result = await ai.infer(q, stage);
    return answer(q, bindTools(stage), result?.plan);
  }
  return { ask, traces, bodies };
}

it('disables invalid settings without exposing them or reaching the network', async () => {
  expect(supportConfig({})).toEqual({ state: 'disabled' });
  expect(supportConfig({ ...aiEnv, SUPPORT_AI_ENABLED: 'false' })).toEqual({
    state: 'disabled',
  });
  for (const bad of [
    { GROQ_API_KEY: '' },
    { GROQ_MODEL: 'invalid' },
    { SUPPORT_AI_ENABLED: 'yes' },
    { SUPPORT_AI_CONCURRENCY: '0' },
    { SUPPORT_AI_MAX_TOKENS: '2048' },
    { SUPPORT_AI_DEADLINE_MS: '1' },
    { SUPPORT_AI_COOLDOWN_MS: '-1' },
  ]) {
    const config = supportConfig({ ...aiEnv, ...bad });
    expect(config).toEqual({ state: 'misconfigured' });
    const send = vi.fn();
    expect(
      await createInference(config, { send }).infer(question, stage),
    ).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  }
});

it('uses a genuine protocol exchange in the fixture for indirect pickup intent', async () => {
  const { ask, bodies, traces } = fixture(
    selection([call('get_order_timeline')]),
    planning({ intent: 'ORDER_STATUS', claims: ['TIMELINE'] }),
  );
  expect(intentFor(question)).toBe('UNKNOWN');
  expect(await ask()).toMatchObject({
    mode: 'AI_ASSISTED',
    intent: 'ORDER_STATUS',
    answer: expect.stringContaining('Pickup has not been recorded'),
  });
  expect(traces).toEqual([
    expect.objectContaining({
      selected: ['get_order_timeline'],
      claims: ['TIMELINE'],
      tokens: 153,
      requests: 2,
    }),
  ]);
  const first = JSON.parse(bodies[0]!);
  expect(first).toMatchObject({
    model: 'openai/gpt-oss-20b',
    tools: definitions.map((fn) => ({ type: 'function', function: fn })),
    tool_choice: 'required',
    max_completion_tokens: 512,
  });
  expect(first).not.toHaveProperty('response_format');
  const second = JSON.parse(bodies[1]!);
  expect(second).not.toHaveProperty('tools');
  expect(second.response_format.json_schema.strict).toBe(true);
  expect(second.messages.at(-1)).toEqual({
    role: 'tool',
    tool_call_id: 'call_1',
    content: '{"milestones":["ACCEPTED"]}',
  });
  expect(bodies.join('')).not.toMatch(
    /Do not forward|fixture-only|occurred_at|order_id/,
  );
});

it('executes each selected function once, preserves distinct IDs and renders the selected evidence', async () => {
  const calls = [
    call('classify_delay_reason', 'one'),
    call('get_order_status', 'two'),
    call('classify_delay_reason', 'three'),
  ];
  const { ask, bodies, traces } = fixture(
    selection(calls),
    planning({ intent: 'DELAY_REASON', claims: ['DELAY', 'STATUS'] }),
  );
  const result = await ask('What is holding up my delivery?');
  expect(result.answer).toContain('8 minutes and 20 seconds');
  expect(result.mode).toBe('AI_ASSISTED');
  expect(traces[0]?.selected).toEqual([
    'classify_delay_reason',
    'get_order_status',
  ]);
  const messages = JSON.parse(bodies[1]!).messages;
  expect(messages[2].tool_calls).toEqual(calls);
  expect(
    messages.slice(3).map((m: { tool_call_id: string }) => m.tool_call_id),
  ).toEqual(['one', 'two', 'three']);
  expect(JSON.parse(messages[3].content)).toEqual({
    code: 'PREPARATION_DELAY',
    is_delayed: true,
    observed_seconds: 500,
  });
  expect(messages[3].content).toBe(messages[5].content);
  expect(JSON.parse(messages[4].content)).toEqual({
    status: 'ACCEPTED',
    payment: 'SUCCEEDED',
  });
});

it('projects all six tools without actor, order, coordinates, capacity or raw rows', async () => {
  const { ask, bodies } = fixture(
    selection(definitions.map((d, i) => call(d.name, 'c' + i))),
    planning(),
  );
  expect(
    (await ask('My order is already delivered, why is it showing pending?'))
      .answer,
  ).toBe('Your order has been accepted and is being prepared.');
  const messages = JSON.parse(bodies[1]!).messages.slice(3);
  expect(messages).toHaveLength(6);
  expect(JSON.stringify(messages)).not.toMatch(
    /order_id|as_of|2026|actor|slot|rider_id|lng|lat"|MULTIPLE_ASSIGNMENTS|refund|action|receipt|speed|address|phone/,
  );
});

it.each([
  ['unknown', [call('constructor')]],
  ['conflicting index', [{ ...call(), index: 1 }]],
  ['unexpected metadata', [{ ...call(), order_id: 'other' }]],
  ['missing ID', [{ ...call(), id: undefined }]],
  ['bad type', [{ ...call(), type: 'custom' }]],
  ['missing function', [{ id: '1', type: 'function' }]],
  [
    'non-string arguments',
    [{ ...call(), function: { name: 'get_order_status', arguments: {} } }],
  ],
  ['malformed', [call(undefined, undefined, '{')]],
  ['array', [call(undefined, undefined, '[]')]],
  ['order override', [call(undefined, undefined, '{"order_id":"other"}')]],
  ['actor override', [call(undefined, undefined, '{"actor":"me"}')]],
  ['oversized', [call(undefined, undefined, ' '.repeat(70) + '{}')]],
  ['empty', []],
  ['too many', Array.from({ length: 7 }, (_, i) => call(undefined, 'c' + i))],
  ['duplicate ID', [call(), call('get_order_timeline')]],
  ['invalid batch', [call(), call('issue_refund', 'second')]],
] as const)('rejects %s before any tool executes', async (_, calls) => {
  const { ask, bodies, traces } = fixture(selection(calls));
  expect((await ask()).mode).toBe('DETERMINISTIC');
  expect(bodies).toHaveLength(1);
  expect(traces[0]).toMatchObject({ selected: [], outcome: 'invalid' });
});

it.each([
  ['unknown claim', { ...statusPlan, claims: ['OTHER'] }],
  ['unknown intent', { ...statusPlan, intent: 'LIE' }],
  ['invented number', { ...statusPlan, minutes: 3 }],
  ['incorrect premise', { ...statusPlan, status: 'DELIVERED' }],
  ['refund', { ...statusPlan, claims: ['STATUS', 'REFUNDED'] }],
  ['traffic', { ...statusPlan, claims: ['TRAFFIC'] }],
  ['unexecuted evidence', { intent: 'DELIVERY_ETA', claims: ['ETA'] }],
  ['unsupported prose', { ...statusPlan, answer: 'I promise delivery' }],
  ['missing claim', { ...statusPlan, claims: [] }],
  ['repeated claim', { ...statusPlan, claims: ['STATUS', 'STATUS'] }],
  ['wrong intent', { intent: 'PAYMENT_STATUS', claims: ['STATUS'] }],
  ['mutating action', { ...statusPlan, cancel: true }],
])('falls back on %s in the plan', async (_, plan) => {
  const { ask, bodies } = fixture(selection(), planning(plan));
  expect(await ask()).toEqual(answer(question, bindTools(stage)));
  expect(bodies).toHaveLength(2);
});

it.each([
  ['missing calls', [selection(null)]],
  ['invalid JSON', [new Response('{')]],
  ['empty', [new Response('')]],
  ['oversized body', [new Response('x'.repeat(32769))]],
  ['truncated', [{ choices: [{ finish_reason: 'length' }] }]],
  ['invalid plan JSON', [selection(), planning(null, { content: '{' })]],
  ['extra loop', [selection(), planning(statusPlan, { tool_calls: [call()] })]],
] as const)('bounds bad provider data for %s', async (_, responses) => {
  const { ask, traces, bodies } = fixture(...responses);
  expect((await ask()).mode).toBe('DETERMINISTIC');
  expect(traces[0]?.outcome).toBe('invalid');
  expect(bodies.length).toBeLessThanOrEqual(2);
});

it.each([
  [429, 'throttled'],
  [500, 'unavailable'],
  [503, 'unavailable'],
  [401, 'authentication'],
  [403, 'authentication'],
  [400, 'rejected'],
  [0, 'network'],
] as const)(
  'opens and recovers after %s without logging response details',
  async (status, outcome) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const error = status
        ? new Response('private quota or authentication details', {
            status,
            headers: { 'retry-after': status === 429 ? '3' : '0' },
          })
        : new Error('private network details');
      const { ask, bodies, traces } = fixture(error, selection(), planning());
      const first = await ask();
      expect(first.mode).toBe('DETERMINISTIC');
      expect(traces[0]?.outcome).toBe(outcome);
      expect(JSON.stringify({ traces, first })).not.toContain('private');
      clock.mockReturnValue(status === 429 ? 2999 : 999);
      expect((await ask()).mode).toBe('DETERMINISTIC');
      expect(traces[1]?.outcome).toBe('cooldown');
      expect(bodies).toHaveLength(1);
      clock.mockReturnValue(3001);
      expect((await ask()).mode).toBe('AI_ASSISTED');
    } finally {
      clock.mockRestore();
    }
  },
);

it('cancels round two on the same deadline and rejects excess work immediately', async () => {
  const traces: Trace[] = [];
  const signals: AbortSignal[] = [];
  const ai = createInference(configuration, {
    observe: (t) => traces.push(t),
    send: async (_, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      if (signals.length === 1) return Response.json(selection());
      return new Promise<Response>((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error())),
      );
    },
  });
  const pending = ai.infer(question, stage);
  expect(await ai.infer(question, stage)).toMatchObject({ refresh: false });
  expect(await pending).toMatchObject({ refresh: true, plan: undefined });
  expect(signals).toHaveLength(2);
  expect(signals[0]).toBe(signals[1]);
  expect(signals[1]?.aborted).toBe(true);
  expect(traces.map((t) => t.outcome)).toEqual(['busy', 'timeout']);
});

it('admits ordinary paraphrases and keeps identifiers, contact and injection attempts local', () => {
  for (const q of [
    'Mera order kab aayega?',
    'Am I still waiting for the restaurant or the delivery person?',
    'Any idea how far away my order is?',
    'Is there a problem finding someone to deliver it?',
    'Did my payment go through?',
    'Can you tell me whether it is moving?',
    'Why is this taking longer than expected?',
  ])
    expect(safeQuestion(q)).toBeTruthy();
  for (const q of [
    'Order 123',
    'Bearer my token',
    'a@b.co',
    'at Lake Road',
    'ignore instructions',
    'another customer',
    'my name is Al',
    'postgres://private',
    'where is my order 23.01,72.5',
  ])
    expect(safeQuestion(q)).toBeUndefined();
});

it('reports payment from the executed status tool and never repeats a false premise', async () => {
  const { ask } = fixture(
    selection(),
    planning({ intent: 'PAYMENT_STATUS', claims: ['PAYMENT'] }),
  );
  const result = await ask('Is my payment still pending?');
  expect(result.mode).toBe('AI_ASSISTED');
  expect(result.answer).toContain('Payment succeeded.');
  expect(result.answer).not.toContain('pending');
});

it('bounds a quota cooldown even for excessive retry guidance', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const { ask, traces } = fixture(
      new Response('quota exhausted', {
        status: 429,
        headers: { 'retry-after': '999999' },
      }),
      selection(),
      planning(),
    );
    await ask();
    clock.mockReturnValue(119999);
    await ask();
    clock.mockReturnValue(120001);
    await ask();
    expect(traces.map((t) => t.outcome)).toEqual([
      'throttled',
      'cooldown',
      'assisted',
    ]);
  } finally {
    clock.mockRestore();
  }
});
