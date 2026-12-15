// SPDX-License-Identifier: MIT OR Apache-2.0
// Amounts in dollars (default) or big blinds, everywhere at the table, in the hand log and history;
// a per-device preference (localStorage through prefs.tsx). A switch like "Sit out next hand"
// next to it in the table footer; in Settings the row title carries the label instead.
import { useI18n } from '../../i18n';
import { Switch } from '../kit/kit';
import { usePrefs } from '../prefs';

export function UnitsToggle({ withLabel = true }: { withLabel?: boolean }) {
  const { t } = useI18n();
  const { prefs, set } = usePrefs();
  return (
    <span className="units-toggle" data-testid="units-toggle" title={t('units.hint')}>
      <Switch checked={prefs.showBB} onChange={(showBB) => set({ showBB })} label={withLabel ? t('units.inBB') : undefined} />
    </span>
  );
}
