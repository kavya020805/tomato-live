import { useCallback, useEffect, useRef, useState } from 'react';
import { Inspector } from './inspector/Inspector.tsx';
import { MapPanel } from './map/MapPanel.tsx';
import { MetricsStrip } from './MetricsStrip.tsx';
import { PlaybackDock } from './playback/PlaybackDock.tsx';
import type { Player } from './replay/player.ts';
import type { Moments } from './replay/selectors.ts';
import type { Selection } from './replay/selection.ts';
import { ResultsDialog } from './ResultsDialog.tsx';
import { TopBar } from './TopBar.tsx';
import { usePlayer, useReducedMotion, useShortcuts } from './ui/hooks.ts';

type Props = { player: Player; moments: Moments; ignoredEvents: number };

export function Workspace({ player, moments, ignoredEvents }: Props) {
  const { state, ended } = usePlayer(player);
  const reducedMotion = useReducedMotion();
  const [selection, setSelection] = useState<Selection | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [resultsOpen, setResultsOpen] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const inspector = useRef<HTMLElement>(null);
  const sheetHandle = 48;
  // Read when the camera moves. The sheet may still be sliding by then, so the
  // state of the button decides and not the position on screen.
  const coveredBottom = useCallback(() => {
    const sheet = inspector.current;
    const open = sheet?.querySelector('.sheet-handle[aria-expanded="true"]');
    return sheet && open && getComputedStyle(sheet).position === 'fixed'
      ? sheet.offsetHeight - sheetHandle
      : 0;
  }, []);

  // Movement starts on its own only for people who have not asked for less.
  const autoplay = useRef(!reducedMotion);
  useEffect(() => {
    if (autoplay.current) player.play();
    return () => player.pause();
  }, [player]);

  const select = useCallback((next: Selection | null) => {
    setSelection(next);
    if (next) setSheetOpen(true);
  }, []);

  const restart = useCallback(() => {
    setSelection(null);
    player.restart();
  }, [player]);

  const jumpToBatch = useCallback(
    (index: number) => {
      const batch = moments.batches[index];
      if (!batch) return;
      player.seek(batch.confirmedAt);
      select({ kind: 'batch', id: batch.id });
    },
    [moments, player, select],
  );

  useShortcuts(
    useCallback(
      (event) => {
        const target = event.target as HTMLElement;
        // Sliders, radios and switches do not need these keys for typing.
        const typing = target.closest('input[type="text"]');
        const control = target.closest(
          'button, a, input:not([type="range"], [type="radio"])',
        );
        if (event.key === ' ' && !control) {
          event.preventDefault();
          player.toggle();
        } else if (event.key === '/' && !typing) {
          event.preventDefault();
          setSheetOpen(true);
          // The field may only just have become visible.
          requestAnimationFrame(() => search.current?.focus());
        } else if (event.key === 'Escape') setSelection(null);
      },
      [player],
    ),
  );

  return (
    <div className="workspace" data-sheet={sheetOpen ? 'open' : 'closed'}>
      <TopBar
        document={player.timeline.document}
        onResults={() => setResultsOpen(true)}
      />
      <main className="stage-area">
        <h1 className="sr-only">Dispatch replay</h1>
        <MetricsStrip state={state} />
        <MapPanel
          player={player}
          selection={selection}
          reducedMotion={reducedMotion}
          coveredBottom={coveredBottom}
          onSelect={select}
        />
        <PlaybackDock
          player={player}
          moments={moments}
          onRestart={restart}
          onJumpToBatch={jumpToBatch}
        />
      </main>
      <Inspector
        player={player}
        moments={moments}
        selection={selection}
        sheetOpen={sheetOpen}
        rootRef={inspector}
        searchRef={search}
        onSelect={select}
        onSheet={setSheetOpen}
        onJumpToBatch={jumpToBatch}
      />
      <ResultsDialog
        open={resultsOpen}
        timeline={player.timeline}
        ignoredEvents={ignoredEvents}
        onClose={() => setResultsOpen(false)}
      />
      <p className="sr-only" role="status">
        {ended ? 'End of the recording.' : ''}
      </p>
    </div>
  );
}
