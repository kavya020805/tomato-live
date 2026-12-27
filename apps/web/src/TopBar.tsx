import { ArrowUpRight } from 'lucide-react';
import { createContext, use, type MouseEvent, type ReactNode } from 'react';
import { modes, type Mode } from './mode.ts';
import { BrandMark } from './ui/Brand.tsx';

export const repository = 'https://github.com/kavya020805/tomato-live';

export const ModeContext = createContext<{
  mode: Mode;
  go: (mode: Mode) => void;
}>({ mode: 'simulation', go: () => undefined });

/** A link to a mode that changes the view without loading the page again. */
export function ModeLink(props: {
  mode: Mode;
  className?: string;
  children: ReactNode;
}) {
  const { mode, go } = use(ModeContext);
  const open = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button)
      return;
    event.preventDefault();
    go(props.mode);
  };
  return (
    <a
      href={modes[props.mode].path}
      className={props.className}
      aria-current={mode === props.mode ? 'page' : undefined}
      onClick={open}
    >
      {props.children}
    </a>
  );
}

/** The API description of this server, and the source of everything here. */
export function ProjectLinks({ className }: { className: string }) {
  return (
    <>
      <a className={className} href="/docs" target="_blank" rel="noreferrer">
        API docs
        <ArrowUpRight size={14} aria-hidden="true" />
      </a>
      <a
        className={className}
        href={repository}
        target="_blank"
        rel="noreferrer"
      >
        GitHub
        <ArrowUpRight size={14} aria-hidden="true" />
      </a>
    </>
  );
}

export function TopBar({ children }: { children?: ReactNode }) {
  return (
    <header className="topbar">
      <a className="brand" href="/" aria-label="Tomato Live, start page">
        <BrandMark size={24} />
        <span>Tomato Live</span>
      </a>
      <nav className="modes" aria-label="Mode">
        {(Object.keys(modes) as Mode[]).map((mode) => (
          <ModeLink key={mode} mode={mode}>
            {modes[mode].name}
          </ModeLink>
        ))}
      </nav>
      <nav className="project" aria-label="Project">
        <ProjectLinks className="topbar-link" />
      </nav>
      {children}
    </header>
  );
}
