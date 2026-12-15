// SPDX-License-Identifier: MIT OR Apache-2.0
// Help → the article on how the protocol works (CLIENT.md §4): the English text of help/article.en.md in
// one readable column, opened from Help at `#/help/article`. Links open in a new tab on the web; the
// desktop shell opens allow-listed hosts only, so there they read as text with their URL.
import { useEffect } from 'react';
import article from '../../help/article.en.md?raw';
import { useI18n } from '../../i18n';
import { Page } from '../app/Shell';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';
import { Markdown, parseBlocks, titleOf } from '../kit/markdown';

const BLOCKS = parseBlocks(article);
const TITLE = titleOf(BLOCKS);

export function ArticleScreen() {
  const { t } = useI18n();
  const { state } = useApp();
  useEffect(() => window.scrollTo(0, 0), []);
  return (
    <Page
      title={<span lang="en">{TITLE}</span>}
      actions={
        <a className="btn" href="#/help" data-testid="help-article-back">
          <Icon name="chevronLeft" size={16} />
          {t('help.article.back')}
        </a>
      }
    >
      <article className="panel article" lang="en" data-testid="help-article">
        <div className="panel__body article__body">
          <Markdown blocks={BLOCKS} links={state.shell === 'web' ? 'open' : 'text'} />
        </div>
      </article>
    </Page>
  );
}
