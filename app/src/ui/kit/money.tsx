// SPDX-License-Identifier: MIT OR Apache-2.0
// Money and gas for people (docs/CLIENT.md §4): the gas token in its own unit (or dollars where it
// is the dollar), and the faucets of the network profile for either asset.
import { formatGas, type GasFmt } from '../../model/costs';
import { useI18n } from '../../i18n';
import { useApp } from '../app/store';
import { Icon } from './Icon';

/**
 * Formats a gas-token amount of the current network: in dollars when its price is known ("$0.00014";
 * `mode` 'both' adds the token, 'token' leads with it), else in the token ("0.003 XPL"); in dollars
 * where the gas token is the dollar token.
 */
export function useGasFmt(): (wei: bigint, mode?: GasFmt) => string {
  const { state } = useApp();
  const { fmt } = useI18n();
  return (wei, mode = 'usd') => formatGas(wei, state.network, fmt.locale, mode);
}

/**
 * Faucet links of the network profile for `asset` (test networks); on the local anvil the dev
 * faucet, which gives both gas and test dollars.
 */
export function FaucetLinks({ asset, testId }: { asset: 'gas' | 'money'; testId?: string }) {
  const { t } = useI18n();
  const { state, port } = useApp();
  const net = state.network;
  if (net.local) {
    return (
      <button className="btn btn--sm btn--faucet" onClick={() => void port.commands.devFaucet().catch(() => {})} data-testid={testId ?? 'dev-faucet'}>
        {t('onb.gas.devFaucet')}
      </button>
    );
  }
  // Where gas and money are one balance, any faucet of either kind gives both.
  const list = net.faucets.filter((f) => f.asset === asset || net.money.sharesNativeBalance);
  if (!list.length) return null;
  return (
    <div className="faucet-links">
      <div className="faucet-links__actions">
        {list.map((f) => (
          <a key={f.url} className="btn btn--sm btn--faucet" href={f.url} target="_blank" rel="noreferrer noopener" data-testid={testId ?? 'faucet-link'}>
            <Icon name="external" size={14} />
            {t('onb.gas.faucet', { name: f.name })}
          </a>
        ))}
      </div>
      <p className="faucet-links__network" data-testid="faucet-network-note">
        {t('onb.gas.faucetNetwork', { network: net.name })}
      </p>
    </div>
  );
}
