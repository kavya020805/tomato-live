import type { AppConfig } from '../config.ts';
import type { DemoCaller, Exhausted, Reserve } from './budget.ts';
import type { Evidence } from './evidence.ts';
import { groq, ProviderError, type Provider, type Usage } from './groq.ts';
import {
  compact,
  InvalidOutput,
  validateCalls,
  validatePlan,
  type Plan,
} from './plan.ts';
import { bindTools, type Name } from './tools.ts';

// Fail closed on unknown words, numbers, identifiers, addresses and punctuation.
// Reconstruct only canonical vocabulary, never forward a raw customer message.
const vocabulary = new Set(
  (
    'a about accepted after ago already am an and any anyone are arrive arrived arriving arrival assigned at away be been before being by can check collected collecting collection coming complete completed could current customer ' +
    'delay delayed deliver delivered delivering delivery did do does done driver early en expected expect far find finding food for from get getting go going gone has have help here hold holding how i idea in is it its just ' +
    'kitchen know late latest left long longer me minutes money more much moving my near now of on or order out over paid pay payment pending person picked pickup picking placed please prepared preparing problem progress ready reason received restaurant rider route ' +
    'sent should showing so someone something soon stage started status still stuck succeeded successful taking tell than the there this through time to track tracking transit update up wait waiting way what when where whether who why will with would yet you eta ' +
    'mera meri kab tak aayega ayega kaha kahan hai hua ho gaya kitna time lagega kyun kyu itna der abhi nahi mila paise aa raha hain bhai'
  ).split(' '),
);

export function safeQuestion(raw: string) {
  if (raw.length > 240 || !/^[a-zA-Z ?!,'’]+$/.test(raw)) return;
  const words = raw
    .toLowerCase()
    .replace(/['’]s\b/g, ' is')
    .split(/[^a-z]+/)
    .filter(Boolean);
  if (words.length && words.every((w) => vocabulary.has(w)))
    return words.join(' ');
}

type Outcome =
  | 'assisted'
  | 'busy'
  | 'cooldown'
  | 'shutdown'
  | 'timeout'
  | 'network'
  | 'invalid'
  | 'exhausted'
  | 'unverified'
  | ProviderError['reason'];
export type Trace = Usage & {
  outcome: Outcome;
  demo: boolean;
  /** Which allowance was used up, for outcome `exhausted`. */
  limit?: Exhausted;
  elapsedMs: number;
  selected: Name[];
  claims: Plan['claims'];
};
export type InferenceOptions = {
  send?: typeof fetch;
  observe?: (trace: Trace) => void;
};

/** Anyone can start a demonstration, so together they hold one place. */
const demoConcurrency = 1;

export function createInference(
  config: AppConfig['supportAI'],
  reserve: Reserve,
  options: InferenceOptions = {},
) {
  const active = new Set<AbortController>();
  let demos = 0;
  const provider: Provider | undefined =
    config.state === 'enabled' ? groq(config, options.send) : undefined;
  let closed = false;
  let resumeAt = 0;
  async function infer(raw: string, facts: Evidence, demo?: DemoCaller) {
    if (config.state !== 'enabled' || !provider) return;
    if (demo && !config.demo) return;
    const question = safeQuestion(raw);
    if (!question) return;
    const started = performance.now();
    const tools = bindTools(facts);
    const usage = { requests: 0, tokens: 0 };
    function finish(outcome: Outcome, plan?: Plan, limit?: Exhausted) {
      const selected = tools.used();
      options.observe?.({
        ...usage,
        outcome,
        demo: !!demo,
        ...(limit ? { limit } : {}),
        elapsedMs: Math.round(performance.now() - started),
        selected,
        claims: plan?.claims ?? [],
      });
      return { selected, plan, refresh: usage.requests > 0 };
    }
    if (closed) return finish('shutdown');
    if (started < resumeAt) return finish('cooldown');
    if (active.size >= config.concurrency || (demo && demos >= demoConcurrency))
      return finish('busy');
    const controller = new AbortController();
    active.add(controller);
    if (demo) demos++;
    const timer = setTimeout(() => controller.abort(), config.deadlineMs);
    const context = { question, signal: controller.signal, usage };
    try {
      // Without a recorded reservation nothing may reach the provider. This
      // says nothing about the provider, so it opens no cooldown.
      let limit: Exhausted | null;
      try {
        limit = await reserve(demo);
      } catch {
        return finish('unverified');
      }
      if (limit) return finish('exhausted', undefined, limit);
      if (controller.signal.aborted)
        return finish(closed ? 'shutdown' : 'timeout');
      const calls = validateCalls(await provider.select(context));
      const results = new Map<Name, unknown>();
      for (const { name } of calls)
        if (!results.has(name)) results.set(name, compact(name, tools));
      const plan = validatePlan(
        await provider.plan(context, calls, results),
        tools.used(),
      );
      if (
        controller.signal.aborted ||
        performance.now() - started >= config.deadlineMs
      )
        throw new InvalidOutput();
      return finish('assisted', plan);
    } catch (error) {
      if (closed) return finish('shutdown');
      const reason = controller.signal.aborted
        ? 'timeout'
        : error instanceof ProviderError
          ? error.reason
          : error instanceof SyntaxError || error instanceof InvalidOutput
            ? 'invalid'
            : 'network';
      if (reason !== 'invalid') {
        const retry = error instanceof ProviderError ? error.retryMs : 0;
        resumeAt = Math.max(
          resumeAt,
          performance.now() +
            Math.min(120000, Math.max(config.cooldownMs, retry)),
        );
      }
      return finish(reason);
    } finally {
      clearTimeout(timer);
      active.delete(controller);
      if (demo) demos--;
    }
  }
  return {
    infer,
    stop() {
      closed = true;
      for (const controller of active) controller.abort();
    },
  };
}
