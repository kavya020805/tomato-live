export const aiEnv = {
  SUPPORT_AI_ENABLED: 'true',
  GROQ_API_KEY: 'fixture-only',
};
export function call(name = 'get_order_status', id = 'call_1', args = '{}') {
  return { type: 'function', id, function: { name, arguments: args } };
}
export const statusPlan = { intent: 'ORDER_STATUS', claims: ['STATUS'] };
export function selection(calls: unknown = [call()]) {
  return {
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: calls,
          content: 'Do not forward',
          reasoning: 'Do not forward',
        },
      },
    ],
    usage: { total_tokens: 101 },
  };
}
export function planning(plan: unknown = statusPlan, extra: object = {}) {
  return {
    choices: [
      {
        finish_reason: 'stop',
        message: { role: 'assistant', content: JSON.stringify(plan), ...extra },
      },
    ],
    usage: { total_tokens: 52 },
  };
}
