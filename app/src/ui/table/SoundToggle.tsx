// SPDX-License-Identifier: MIT OR Apache-2.0
// Speaker button in the table header (CLIENT.md §4 "Sounds"): turns the table's sounds on and off
// without leaving the table. The same per-device preference as Settings → "Sound effects", so the
// change applies in every app window.
import { useI18n } from '../../i18n';
import { Icon } from '../kit/Icon';
import { usePrefs } from '../prefs';
import { playCues } from '../sfx';

export function SoundToggle() {
  const { t } = useI18n();
  const { prefs, set } = usePrefs();
  const on = prefs.sound;
  const toggle = () => {
    set({ sound: !on });
    // Turning sound on answers with a short sample, so the player knows it works (the click is
    // the user gesture that lets the browser start audio).
    if (!on) playCues(['call']);
  };
  return (
    <button
      type="button"
      className={`btn btn--icon btn--ghost sound-toggle${on ? '' : ' sound-toggle--off'}`}
      aria-label={t('set.prefs.sound')}
      aria-pressed={on}
      title={on ? t('table.sound.mute') : t('table.sound.unmute')}
      onClick={toggle}
      data-testid="sound-toggle"
    >
      <Icon name={on ? 'volume' : 'volumeOff'} size={18} />
    </button>
  );
}
