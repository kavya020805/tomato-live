import { ArrowUp, BadgeCheck, Sparkles } from 'lucide-react';
import { useState, type SubmitEvent } from 'react';
import { plural, wallClock, words } from '../../ui/format.ts';
import type { Demo, Question } from '../Demo.ts';
import type { LiveOrder } from '../model.ts';
import { evidenceText, problemText } from '../text.ts';
import { useDemo } from '../useDemo.ts';
import { OrderChoice } from './parts.tsx';

const suggestions = [
  'Where is my order?',
  'Why is my order delayed?',
  'How much longer will delivery take?',
  'Has my rider collected the order?',
  'Is a rider assigned?',
];

function Answer({ entry }: { entry: Question }) {
  const { question, answer } = entry;
  return (
    <li>
      <p className="question">{question}</p>
      {answer ? (
        <>
          <p className="answer">{answer.answer}</p>
          <p className="answer-source">
            {answer.mode === 'AI_ASSISTED' ? (
              <span title="A model read the question. Every fact comes from the order's own record.">
                <Sparkles size={13} aria-hidden="true" />
                AI-assisted
              </span>
            ) : (
              <span title="Fixed rules answered from the order's own record. No model was used.">
                <BadgeCheck size={13} aria-hidden="true" />
                Verified rules
              </span>
            )}
            <span>
              {answer.delay.is_delayed === null
                ? 'Delay unknown'
                : answer.delay.is_delayed
                  ? `Late: ${words(answer.delay.code)}`
                  : 'No delay found'}
            </span>
            <span className="mono">{wallClock(answer.as_of)}</span>
            {answer.tools_used.length > 0 && (
              <span className="answer-evidence">
                {evidenceText(answer.tools_used)}
              </span>
            )}
          </p>
        </>
      ) : (
        <p className="answer answer-waiting">Checking the order</p>
      )}
    </li>
  );
}

/** Questions of the customer. They are kept here only until the page closes. */
export function SupportPanel(props: {
  demo: Demo;
  live: LiveOrder | undefined;
}) {
  const { demo, live } = props;
  const { questions, busy, problem, status } = useDemo(demo);
  const [text, setText] = useState('');
  const asking = busy.has('ask');
  const failed = problem?.action === 'ask' ? problemText(problem) : null;
  if (!live)
    return (
      <section>
        <p className="lead-text">Support needs an order</p>
        <p className="lead-note">
          Answers come from the evidence of one order, so place it first.
        </p>
      </section>
    );
  const ask = (question: string) => {
    if (asking || !question.trim()) return;
    setText('');
    void demo.ask(question);
  };
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    ask(text);
  };
  return (
    <>
      <section>
        <OrderChoice demo={demo} />
        <p className="section-note">
          {status?.features.support_ai
            ? `A hosted model may read up to ${plural(status.support_ai_questions, 'question')} of this demonstration. Fixed rules answer the rest. Status, times and delays always come from the order record.`
            : 'This server answers with fixed rules from the order record. No model is used.'}
        </p>
        <div className="suggestions" role="group" aria-label="Suggestions">
          {suggestions.map((question) => (
            <button
              key={question}
              type="button"
              className="button small"
              disabled={asking}
              onClick={() => ask(question)}
            >
              {question}
            </button>
          ))}
        </div>
        <form className="ask" onSubmit={submit}>
          <input
            type="text"
            aria-label="Your question"
            placeholder="Ask about this order"
            maxLength={500}
            autoComplete="off"
            value={text}
            onChange={({ target }) => setText(target.value)}
          />
          <button
            type="submit"
            className="icon-button"
            aria-label="Ask"
            disabled={asking || !text.trim()}
          >
            <ArrowUp size={17} />
          </button>
        </form>
        {failed && (
          <p className="ask-failed" role="alert">
            <b>{failed.title}.</b> {failed.detail}
          </p>
        )}
      </section>
      <section>
        <ol className="answers" aria-label="Answers" aria-live="polite">
          {[...questions].reverse().map((entry) => (
            <Answer key={entry.id} entry={entry} />
          ))}
        </ol>
        {questions.length === 0 && (
          <p className="section-note">No questions asked yet.</p>
        )}
      </section>
    </>
  );
}
