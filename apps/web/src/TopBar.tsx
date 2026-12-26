import { ArrowUpRight, ClipboardCheck } from 'lucide-react';
import type { ReplayDocument } from './replay/types.ts';
import { BrandMark } from './ui/Brand.tsx';

export const repository = 'https://github.com/kavya020805/tomato-live';

type Props = { document: ReplayDocument; onResults: () => void };

export function TopBar({ document, onResults }: Props) {
  const { scenario, orders, actors } = document;
  return (
    <header className="topbar">
      <a className="brand" href="/" aria-label="Tomato Live, reload the replay">
        <BrandMark size={24} />
        <span>Tomato Live</span>
      </a>
      <p className="recorded">
        <span className="recorded-mark" aria-hidden="true" />
        Recorded simulation
      </p>
      <p className="scenario">
        {orders.length} synthetic orders, {actors.riders.length} riders,{' '}
        {scenario.name} scenario
      </p>
      <nav aria-label="Project">
        <a
          className="topbar-link"
          href={`${repository}/blob/main/docs/API_CONTRACT.md`}
          target="_blank"
          rel="noreferrer"
        >
          API contract
          <ArrowUpRight size={14} aria-hidden="true" />
        </a>
        <a
          className="topbar-link"
          href={repository}
          target="_blank"
          rel="noreferrer"
        >
          GitHub
          <ArrowUpRight size={14} aria-hidden="true" />
        </a>
      </nav>
      <button type="button" className="button" onClick={onResults}>
        <ClipboardCheck size={15} aria-hidden="true" />
        Run results
      </button>
    </header>
  );
}
