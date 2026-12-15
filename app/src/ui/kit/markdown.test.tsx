// SPDX-License-Identifier: MIT OR Apache-2.0
// The article renderer (Help → article): the Markdown subset the article uses, scripts in formulas,
// https-only links, and the article file itself.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import article from '../../help/article.en.md?raw';
import { Markdown, parseBlocks, renderFormula, renderInline, type LinkMode } from './markdown';

const html = (src: string, links: LinkMode = 'open') => renderToString(<Markdown blocks={parseBlocks(src)} links={links} />);

describe('parseBlocks', () => {
  it('splits headings, paragraphs, lists, tables and formulas', () => {
    const src = ['# Title', '', 'One line', 'continues.', '', '## Part', '1. **A.** first', '2. second', '', '- x', '- y', '', '| What | Source |', '|---|---|', '| a | b |', '', '$$', 'Y_l = X_{π(l)}', '$$'].join('\n');
    expect(parseBlocks(src)).toEqual([
      { kind: 'h1', text: 'Title' },
      { kind: 'p', text: 'One line continues.' },
      { kind: 'h2', text: 'Part' },
      { kind: 'ol', items: ['**A.** first', 'second'] },
      { kind: 'ul', items: ['x', 'y'] },
      { kind: 'table', head: ['What', 'Source'], rows: [['a', 'b']] },
      { kind: 'formula', text: 'Y_l = X_{π(l)}' },
    ]);
  });
});

describe('rendering', () => {
  it('leaves the first-level heading to the page title', () => {
    expect(html('# Title\n\nText')).not.toContain('Title');
  });

  it('renders bold and https links; other links stay plain text', () => {
    const out = renderToString(<p>{renderInline('**Bold** and [doc](https://example.org/a_b) and [bad](javascript:alert(1))', 'open')}</p>);
    expect(out).toContain('<strong>Bold</strong>');
    expect(out).toContain('<a href="https://example.org/a_b" target="_blank" rel="noreferrer noopener">doc</a>');
    expect(out).not.toContain('javascript');
    expect(out).toContain('bad');
  });

  it('shows links as text with their URL where they cannot open (desktop)', () => {
    const out = html('See [doc](https://example.org/x).', 'text');
    expect(out).not.toContain('<a ');
    expect(out).toContain('doc<span class="article__url"> (<!-- -->https://example.org/x<!-- -->)</span>');
  });

  it('turns _ and ^ in formulas into subscripts and superscripts', () => {
    const out = renderToString(<p>{renderFormula('∏_{l=1}^{52} (y·a_l + x^i)')}</p>);
    expect(out).toBe('<p>∏<sub>l=1</sub><sup>52</sup> (y·a<sub>l</sub> + x<sup>i</sup>)</p>');
  });

  it('wraps tables so a wide one scrolls inside its box', () => {
    expect(html('| a | b |\n|---|---|\n| 1 | 2 |')).toContain('<div class="article__table"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>');
  });
});

describe('the article file', () => {
  const blocks = parseBlocks(article);
  it('has one title, its sections, the formulas and the references table', () => {
    expect(blocks.filter((b) => b.kind === 'h1')).toHaveLength(1);
    expect(blocks.filter((b) => b.kind === 'h2').length).toBeGreaterThanOrEqual(10);
    expect(blocks.filter((b) => b.kind === 'formula')).toHaveLength(4);
    expect(blocks.some((b) => b.kind === 'table' && b.head[0] === 'What')).toBe(true);
  });
  it('leaves no Markdown or TeX syntax unrendered', () => {
    const out = html(article);
    expect(out).not.toMatch(/\*\*|\$\$|\\[a-z]+|\]\(/);
  });
});
