import { ChevronUp } from 'lucide-react';
import type { ReactNode } from 'react';

type Props = {
  name: string;
  title: string;
  open: boolean;
  onOpen: (open: boolean) => void;
  children: ReactNode;
};

/** The side panel of a live view. On small screens it slides over the map. */
export function Sheet(props: Props) {
  const { name, title, open, onOpen, children } = props;
  return (
    <aside className="inspector" aria-label={name}>
      <button
        type="button"
        className="sheet-handle"
        aria-expanded={open}
        onClick={() => onOpen(!open)}
      >
        <span>{title}</span>
        <ChevronUp size={18} aria-hidden="true" />
      </button>
      <div className="inspector-body">{children}</div>
    </aside>
  );
}
