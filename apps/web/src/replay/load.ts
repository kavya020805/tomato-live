import recordingUrl from '../../../../docs/replay/demo.json?url';
import { Timeline } from './timeline.ts';
import { parseReplay, ReplayError } from './validate.ts';

export type LoadedReplay = { timeline: Timeline; ignoredEvents: number };

/**
 * Reads the one checked-in recording. Vite serves that file in development and
 * copies it into the build, so there is no second copy to keep in step.
 */
export async function loadReplay(signal?: AbortSignal): Promise<LoadedReplay> {
  let input: unknown;
  try {
    const response = await fetch(recordingUrl, signal ? { signal } : {});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    input = await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ReplayError(
      'unreadable',
      'The recording could not be read. Check the connection and try again.',
    );
  }
  const { document, ignoredEvents } = parseReplay(input);
  return { timeline: new Timeline(document), ignoredEvents };
}
