// SPDX-License-Identifier: MIT OR Apache-2.0
// Help (CLIENT.md §4): beta disclaimer, a link to the article on how it works (ArticleScreen), what
// things cost, rules, fairness, what is public on-chain, shortcuts.
import { Fragment } from 'react';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { Page } from '../app/Shell';
import { useApp } from '../app/store';
import { gasIsDollar } from '../../model/costs';
import { Icon } from '../kit/Icon';

/** Rows of "What things cost": label key, value under `<key>.v` (network fees at the network's current gas price, model/costs.ts). */
const COSTS: readonly MsgKey[] = ['help.costs.create', 'help.costs.firstHand', 'help.costs.join', 'help.costs.hand', 'help.costs.topUp', 'help.costs.leave', 'help.costs.money', 'help.costs.name', 'help.costs.grant', 'help.costs.moveFees'];

export function HelpScreen() {
  const { t } = useI18n();
  const { state } = useApp();
  return (
    <Page title={t('help.title')}>
      <div className="help">
        <section className="panel span2" style={{ borderColor: 'rgba(243,167,59,0.35)' }}>
          <div className="panel__body row" style={{ alignItems: 'flex-start', gap: 14 }}>
            <Icon name="alert" size={22} style={{ color: 'var(--amber)', flex: 'none' }} />
            <div>
              <h3>{t('help.beta')}</h3>
              <p style={{ marginTop: 6 }}>{t('help.beta.text')}</p>
            </div>
          </div>
        </section>
        <section className="panel span2" data-testid="help-article-link">
          <div className="panel__body help-article">
            <div>
              <h3>{t('help.article')}</h3>
              <p style={{ marginTop: 6 }}>{t('help.article.text')}</p>
            </div>
            <a className="btn btn--primary" href="#/help/article">
              {t('help.article.open')}
              <Icon name="chevronRight" size={16} />
            </a>
          </div>
        </section>
        <section className="panel span2" data-testid="help-costs">
          <div className="panel__head">
            <h2>{t('help.costs')}</h2>
          </div>
          <div className="panel__body">
            <p className="muted">{t('help.costs.text')}</p>
            {state.network.gasUsd !== null && !gasIsDollar(state.network) && (
              <p className="muted" style={{ marginTop: 6 }} data-testid="help-costs-price">
                {t('help.costs.price')}
              </p>
            )}
            <dl className="kv" style={{ marginTop: 10 }}>
              {COSTS.map((k) => (
                <Fragment key={k}>
                  <dt>{t(k)}</dt>
                  <dd className="num">{t(`${k}.v` as MsgKey)}</dd>
                </Fragment>
              ))}
            </dl>
          </div>
        </section>
        <section className="panel">
          <div className="panel__head">
            <h2>{t('help.rules')}</h2>
          </div>
          <div className="panel__body">
            <p>{t('help.rules.text')}</p>
            <p>{t('help.rules.positions')}</p>
            <p>{t('help.rules.clock')}</p>
            <p>{t('help.rules.preActions')}</p>
          </div>
        </section>
        <section className="panel">
          <div className="panel__head">
            <h2>{t('help.fair')}</h2>
          </div>
          <div className="panel__body">
            <ul>
              <li>{t('help.fair.1')}</li>
              <li>{t('help.fair.2')}</li>
              <li>{t('help.fair.3')}</li>
              <li>{t('help.fair.4')}</li>
            </ul>
          </div>
        </section>
        <section className="panel">
          <div className="panel__head">
            <h2>{t('help.protocol')}</h2>
          </div>
          <div className="panel__body">
            <p>{t('help.protocol.text')}</p>
          </div>
        </section>
        <section className="panel">
          <div className="panel__head">
            <h2>{t('help.shortcuts')}</h2>
          </div>
          <div className="panel__body kbd-list">
            <span className="kbd">F</span>
            <span>{t('help.shortcuts.fold')}</span>
            <span className="kbd">C</span>
            <span>{t('help.shortcuts.call')}</span>
            <span className="kbd">R</span>
            <span>{t('help.shortcuts.raise')}</span>
            <span className="kbd">A</span>
            <span>{t('help.shortcuts.allIn')}</span>
          </div>
        </section>
        <section className="panel span2">
          <div className="panel__head">
            <h2>{t('help.public')}</h2>
          </div>
          <div className="panel__body pub">
            <div className="pub__yes">
              <Icon name="eye" size={16} /> {t('help.public.yes')}
            </div>
            <div className="pub__no">
              <Icon name="lock" size={16} /> {t('help.public.no')}
            </div>
          </div>
        </section>
      </div>
    </Page>
  );
}
