import { ChevronUp, Search, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { Player } from '../replay/player.ts';
import type { Selection } from '../replay/selection.ts';
import { stageOf, type Moments, type Stage } from '../replay/selectors.ts';
import { useMediaQuery, usePlayer } from '../ui/hooks.ts';
import { ActivityList } from './ActivityList.tsx';
import { BatchDetail } from './BatchDetail.tsx';
import { BatchList } from './BatchList.tsx';
import { OrderDetail } from './OrderDetail.tsx';
import { OrderList } from './OrderList.tsx';
import { RiderDetail } from './RiderDetail.tsx';
import { RiderList } from './RiderList.tsx';

type Props = {
  player: Player;
  moments: Moments;
  selection: Selection | null;
  sheetOpen: boolean;
  rootRef: RefObject<HTMLElement | null>;
  searchRef: RefObject<HTMLInputElement | null>;
  onSelect: (selection: Selection | null) => void;
  onSheet: (open: boolean) => void;
  onJumpToBatch: (index: number) => void;
};

const tabs = {
  orders: 'Orders',
  riders: 'Riders',
  shared: 'Shared',
  activity: 'Activity',
} as const;
type Tab = keyof typeof tabs;

const details = {
  order: OrderDetail,
  rider: RiderDetail,
  batch: BatchDetail,
};

export function Inspector(props: Props) {
  const { player, moments, selection, onSelect, sheetOpen, onSheet } = props;
  const { rootRef, searchRef } = props;
  const { state } = usePlayer(player);
  // A closed sheet renders nothing, so playback does not pay for hidden rows.
  const closed = useMediaQuery('(max-width: 899px)') && !sheetOpen;
  const [tab, setTab] = useState<Tab>('orders');
  const [query, setQuery] = useState('');
  const [stage, setStage] = useState<Stage | null>(null);
  const opener = useRef<string | null>(null);
  const { document } = player.timeline;
  const restaurants = useMemo(
    () => new Map(document.orders.map((o) => [o.alias, o.restaurant])),
    [document],
  );

  // Remember which row opened the details, so closing returns there.
  const open = useCallback(
    (next: Selection) => {
      opener.current ??= `row-${next.kind}-${next.id}`;
      onSelect(next);
    },
    [onSelect],
  );
  useEffect(() => {
    if (selection || !opener.current) return;
    const row = globalThis.document.getElementById(opener.current);
    opener.current = null;
    if (row && rootRef.current?.contains(row))
      row.focus({ preventScroll: false });
  }, [selection, rootRef]);

  const term = query.trim().toUpperCase();
  const list = term ? (
    <>
      <OrderList
        state={state}
        restaurants={restaurants}
        stage={null}
        term={term}
        onSelect={open}
      />
      <RiderList state={state} term={term} onSelect={open} />
    </>
  ) : tab === 'riders' ? (
    <RiderList state={state} term="" onSelect={open} />
  ) : tab === 'shared' ? (
    <BatchList
      state={state}
      batches={moments.batches}
      onSelect={open}
      onJump={props.onJumpToBatch}
    />
  ) : tab === 'activity' ? (
    <ActivityList player={player} onSelect={open} />
  ) : (
    <OrderList
      state={state}
      restaurants={restaurants}
      stage={stage}
      term=""
      onStage={setStage}
      onSelect={open}
    />
  );

  const Detail = selection && details[selection.kind];

  const counts: Partial<Record<Tab, number>> = useMemo(() => {
    let placed = 0;
    for (const order of state.orders.values()) if (stageOf(order)) placed += 1;
    return {
      orders: placed,
      riders: state.riders.size,
      shared: state.batches.size,
    };
  }, [state]);

  return (
    <aside className="inspector" aria-label="Inspector" ref={rootRef}>
      <button
        type="button"
        className="sheet-handle"
        aria-expanded={sheetOpen}
        onClick={() => onSheet(!sheetOpen)}
      >
        <span>
          {selection
            ? sheetOpen || selection.kind === 'batch'
              ? 'Details'
              : `Details of ${selection.id}`
            : 'Orders and riders'}
        </span>
        <ChevronUp size={18} aria-hidden="true" />
      </button>
      <div className="inspector-body">
        {closed ? null : Detail ? (
          <Detail
            key={selection.id}
            id={selection.id}
            player={player}
            state={state}
            onSelect={open}
            onClose={() => onSelect(null)}
          />
        ) : (
          <>
            <div className="search">
              <Search size={15} aria-hidden="true" />
              <input
                ref={searchRef}
                type="text"
                inputMode="search"
                autoComplete="off"
                spellCheck={false}
                aria-label="Find an order or rider"
                placeholder="Find O012 or R009"
                value={query}
                onChange={({ target }) => setQuery(target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || !query) return;
                  event.preventDefault();
                  setQuery('');
                }}
              />
              {query ? (
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery('');
                    searchRef.current?.focus();
                  }}
                >
                  <X size={14} />
                </button>
              ) : (
                <kbd aria-hidden="true">/</kbd>
              )}
            </div>
            {!term && (
              <div className="tabs" role="group" aria-label="List">
                {(Object.keys(tabs) as Tab[]).map((name) => (
                  <button
                    key={name}
                    type="button"
                    aria-pressed={tab === name}
                    onClick={() => setTab(name)}
                  >
                    {tabs[name]}
                    {counts[name] !== undefined && (
                      <span className="mono">{counts[name]}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
            {list}
          </>
        )}
      </div>
    </aside>
  );
}
