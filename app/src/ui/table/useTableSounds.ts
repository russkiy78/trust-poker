// SPDX-License-Identifier: MIT OR Apache-2.0
// Plays the table's sounds (CLIENT.md §4 "Sounds") while the table is on screen and the
// "Sound effects" preference is on.
import { useEffect, useRef } from 'react';
import type { TableSnapshot } from '../../model/snapshot';
import { clock } from '../../port/clock';
import { usePrefs } from '../prefs';
import { playCues, unlockAudio } from '../sfx';
import { TableSoundTracker } from './soundCues';

export function useTableSounds(s: TableSnapshot | null): void {
  const { prefs } = usePrefs();
  const on = useRef(prefs.sound);
  on.current = prefs.sound;
  const tracker = useRef<TableSoundTracker | null>(null);
  tracker.current ??= new TableSoundTracker();

  useEffect(() => unlockAudio(), []);
  useEffect(() => {
    if (!s) return;
    // The tracker follows every update even when muted, so turning sound on does not replay them.
    const cues = tracker.current!.update(s);
    if (on.current) playCues(cues);
  }, [s]);
  useEffect(() => {
    if (clock.frozen) return;
    const id = setInterval(() => {
      const cues = tracker.current!.hurry(clock.now());
      if (on.current) playCues(cues);
    }, 1000);
    return () => clearInterval(id);
  }, []);
}
