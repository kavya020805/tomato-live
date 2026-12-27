import { RefreshCw } from 'lucide-react';
import { useRef, useState, type SubmitEvent } from 'react';
import { signIn } from '../api/endpoints.ts';
import { ApiError } from '../api/http.ts';
import { errorText } from '../live/text.ts';
import { ModeLink } from '../TopBar.tsx';
import { ago } from '../ui/format.ts';
import { IconButton } from '../ui/IconButton.tsx';

type Props = {
  scope: 'city' | 'demo' | 'none';
  at: number | null;
  now: number;
  old: boolean;
  loading: boolean;
  error: ApiError | null;
  onRefresh: () => void;
  onAdmin: (token: string | null) => void;
};

/** Whose evidence is shown, how fresh it is, and the way to the rest. */
export function SignIn(props: Props) {
  const { scope, at, now, old, loading, error, onRefresh, onAdmin } = props;
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy || !form.current) return;
    const fields = new FormData(form.current);
    const field = (name: string) => {
      const value = fields.get(name);
      return typeof value === 'string' ? value : '';
    };
    setBusy(true);
    setFailed(null);
    try {
      const { access_token, actor } = await signIn(
        field('login'),
        field('password'),
      );
      if (actor.role !== 'ADMIN') setFailed('This account is not an operator.');
      else {
        setAsking(false);
        onAdmin(access_token);
      }
    } catch (cause) {
      setFailed(
        cause instanceof ApiError && cause.status === 401
          ? 'The login or the password is wrong.'
          : cause instanceof ApiError
            ? errorText(cause).title
            : 'Signing in failed.',
      );
    } finally {
      form.current?.reset();
      setBusy(false);
    }
  };

  const said = error && errorText(error);
  const over = error?.status === 401;
  return (
    <section>
      <h3>
        {scope === 'city'
          ? 'The whole city'
          : scope === 'demo'
            ? 'Your demonstration'
            : 'No evidence yet'}
        {scope !== 'none' && (
          <span className="freshness" data-old={old}>
            {at === null ? 'Loading' : `Read ${ago(now - at)}`}
            <IconButton
              label="Read again"
              tip="left"
              disabled={loading}
              onClick={onRefresh}
            >
              <RefreshCw size={14} />
            </IconButton>
          </span>
        )}
      </h3>
      <p className="section-note">
        {scope === 'city' ? (
          'Orders of demonstrations are not counted here.'
        ) : scope === 'demo' ? (
          'Only the orders and the rider of your own demonstration are counted.'
        ) : (
          <>
            <ModeLink mode="demo" className="link">
              Start a live demo
            </ModeLink>{' '}
            to see its demand and delays here. The numbers of the whole city are
            private to operators.
          </>
        )}
      </p>
      {said && (
        <p className="ask-failed" role="alert">
          <b>{over ? 'The sign-in has ended' : said.title}.</b>{' '}
          {over ? 'Please sign in again.' : said.detail}
          {at !== null && !over && ' The older numbers stay visible.'}
        </p>
      )}
      {scope === 'city' ? (
        <button
          type="button"
          className="button small"
          onClick={() => onAdmin(null)}
        >
          Sign out
        </button>
      ) : asking ? (
        <form
          ref={form}
          className="sign-in"
          onSubmit={(event) => void submit(event)}
        >
          <label>
            Login
            <input
              name="login"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
            />
          </label>
          <label>
            Password
            <input
              name="password"
              type="password"
              autoComplete="current-password"
              required
            />
          </label>
          {failed && (
            <p className="ask-failed" role="alert">
              {failed}
            </p>
          )}
          <div className="panel-actions">
            <button type="submit" className="button primary" disabled={busy}>
              {busy ? 'Signing in' : 'Sign in'}
            </button>
            <button
              type="button"
              className="button quiet"
              onClick={() => {
                setAsking(false);
                setFailed(null);
              }}
            >
              Not now
            </button>
          </div>
        </form>
      ) : (
        <>
          <p className="section-note">
            Live operations — authorized administrator only.
          </p>
          <button
            type="button"
            className="button small"
            onClick={() => setAsking(true)}
          >
            Operator sign-in
          </button>
        </>
      )}
    </section>
  );
}
