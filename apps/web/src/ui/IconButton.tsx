import { useState, type ButtonHTMLAttributes, type ReactNode } from 'react';

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> & {
  label: string;
  tip?: 'top' | 'left';
  children: ReactNode;
};

/** An icon with a name for everyone: read aloud, and shown on hover or focus. */
export function IconButton({
  label,
  tip = 'top',
  className = '',
  children,
  ...rest
}: Props) {
  const [dismissed, setDismissed] = useState(false);
  return (
    <button
      type="button"
      {...rest}
      aria-label={label}
      className={`icon-button ${className}`}
      data-tip={dismissed ? 'off' : 'on'}
      onPointerLeave={() => setDismissed(false)}
      onBlur={() => setDismissed(false)}
      onKeyDown={({ key }) => {
        if (key === 'Escape') setDismissed(true);
      }}
    >
      {children}
      <span className={`tip tip-${tip}`} aria-hidden="true">
        {label}
      </span>
    </button>
  );
}
