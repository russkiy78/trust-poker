// SPDX-License-Identifier: MIT OR Apache-2.0
// Welcome: what Trust Poker is, and the connection wizard's overview (docs/CLIENT.md §4.1): all
// seven steps, confirmations, download size; "Start" opens step 1 (Connect wallet).
import { cards } from '../../model/cards';
import { useI18n } from '../../i18n';
import { MoneySwitch } from '../app/MoneySwitch';
import { LangMenu, NetworkBadge } from '../app/Shell';
import { PlayingCard } from '../cards/PlayingCard';
import { Icon } from '../kit/Icon';
import { Logo } from '../kit/kit';
import { WizardOverview } from './SetupWizard';

const FAN = cards('As Kh Qd Jc Ts');

export function WelcomeScreen() {
  const { t } = useI18n();
  return (
    <div className="welcome">
      <div className="welcome__top">
        <Logo size={34} />
        <b style={{ fontSize: 18 }}>{t('app.name')}</b>
        <span className="badge badge--gold">{t('app.beta')}</span>
        <div className="row">
          <MoneySwitch />
          <NetworkBadge />
          <LangMenu />
        </div>
      </div>
      <div className="welcome__main">
        <div className="welcome__hero">
          <div className="fan fan--hero" aria-hidden="true">
            {FAN.map((c, i) => (
              <div key={c} style={{ left: -45 + (i - 2) * 22, transform: `rotate(${(i - 2) * 11}deg)` }}>
                <PlayingCard id={c} width={72} />
              </div>
            ))}
          </div>
          <h1>{t('welcome.title')}</h1>
          <p className="welcome__lead">{t('welcome.lead')}</p>
          <div className="features">
            <div className="feature">
              <Icon name="shield" size={20} />
              <b>{t('welcome.feature.fair')}</b>
              <span>{t('welcome.feature.fair.text')}</span>
            </div>
            <div className="feature">
              <Icon name="eye" size={20} />
              <b>{t('welcome.feature.private')}</b>
              <span>{t('welcome.feature.private.text')}</span>
            </div>
            <div className="feature">
              <Icon name="zap" size={20} />
              <b>{t('welcome.feature.server')}</b>
              <span>{t('welcome.feature.server.text')}</span>
            </div>
          </div>
        </div>
        <div className="auth-col">
          <div className="auth welcome__setup">
            <b className="welcome__setup-title">{t('wiz.overview.title')}</b>
            <span className="field__hint">{t('welcome.setupLead')}</span>
            <WizardOverview compact />
          </div>
        </div>
      </div>
      <div className="welcome__foot">
        <Icon name="alert" size={16} />
        {t('welcome.beta')}
      </div>
    </div>
  );
}
