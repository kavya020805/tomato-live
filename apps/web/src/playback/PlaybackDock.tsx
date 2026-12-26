import { Pause, Play, RotateCcw, Route } from 'lucide-react';
import { speeds } from '../replay/clock.ts';
import type { Player } from '../replay/player.ts';
import type { Moments } from '../replay/selectors.ts';
import { clockTime } from '../ui/format.ts';
import { usePlayer, usePosition } from '../ui/hooks.ts';
import { IconButton } from '../ui/IconButton.tsx';
import { Scrubber } from './Scrubber.tsx';

type Props = {
  player: Player;
  moments: Moments;
  onRestart: () => void;
  onJumpToBatch: (index: number) => void;
};

function Elapsed({ player }: { player: Player }) {
  const position = usePosition(player);
  return (
    <p className="elapsed mono">
      <span className="sr-only">Recording time </span>
      <b>{clockTime(position)}</b>
      <span> / {clockTime(player.timeline.duration)}</span>
    </p>
  );
}

export function PlaybackDock(props: Props) {
  const { player, moments, onRestart, onJumpToBatch } = props;
  const { playing, speed, ended } = usePlayer(player);
  return (
    <section className="dock" aria-label="Playback">
      <div className="dock-controls">
        <button
          type="button"
          className="play"
          aria-label={playing ? 'Pause' : ended ? 'Play again' : 'Play'}
          onClick={player.toggle}
        >
          {playing ? (
            <Pause size={18} fill="currentColor" strokeWidth={0} />
          ) : (
            <Play size={18} fill="currentColor" strokeWidth={0} />
          )}
        </button>
        <IconButton label="Restart from the beginning" onClick={onRestart}>
          <RotateCcw size={16} />
        </IconButton>
        <Elapsed player={player} />
        {moments.firstBatch && (
          <button
            type="button"
            className="button dock-jump"
            onClick={() => onJumpToBatch(0)}
          >
            <Route size={15} aria-hidden="true" />
            Jump to first batch
          </button>
        )}
        <fieldset className="speeds">
          <legend className="sr-only">Playback speed</legend>
          <span aria-hidden="true" className="speeds-name">
            Playback
          </span>
          {speeds.map((option) => (
            <label key={option}>
              <input
                type="radio"
                name="speed"
                className="sr-only"
                checked={speed === option}
                onChange={() => player.setSpeed(option)}
              />
              <span className="mono">{option}×</span>
            </label>
          ))}
        </fieldset>
      </div>
      <Scrubber player={player} moments={moments} />
    </section>
  );
}
