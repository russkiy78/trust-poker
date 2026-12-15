// SPDX-License-Identifier: MIT OR Apache-2.0
// A small Markdown renderer for the article in Help (CLIENT.md §4): headings, paragraphs, bold, links,
// tables, ordered and unordered lists, and display formulas between `$$` lines, in which `_x` / `_{…}`
// and `^x` / `^{…}` mark subscripts and superscripts. It builds React elements (no HTML strings) and
// makes links only of https URLs.
import { Fragment, type ReactNode } from 'react';

export type Block =
  | { kind: 'h1' | 'h2' | 'h3' | 'p' | 'formula'; text: string }
  | { kind: 'ol' | 'ul'; items: string[] }
  | { kind: 'table'; head: string[]; rows: string[][] };

/** How links are shown: `open` as links that open in a new tab, `text` as their text and URL (the desktop shell opens allow-listed hosts only). */
export type LinkMode = 'open' | 'text';

const HEADING = /^(#{1,3}) +(.*)$/;
const OL_ITEM = /^\d+\. +(.*)$/;
const UL_ITEM = /^[-*] +(.*)$/;
const TABLE_RULE = /^\|?[\s:|-]+\|?$/;

const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

export function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ kind: 'p', text: para.join(' ') });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === '') {
      flush();
      continue;
    }
    if (line === '$$') {
      flush();
      const body: string[] = [];
      while (++i < lines.length && lines[i]!.trim() !== '$$') body.push(lines[i]!.trim());
      out.push({ kind: 'formula', text: body.join(' ') });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      out.push({ kind: (['h1', 'h2', 'h3'] as const)[h[1]!.length - 1]!, text: h[2]!.trim() });
      continue;
    }
    if (line.startsWith('|')) {
      flush();
      const rows: string[][] = [];
      for (; i < lines.length && lines[i]!.trim().startsWith('|'); i++) {
        const l = lines[i]!.trim();
        if (rows.length === 1 && TABLE_RULE.test(l)) continue;
        rows.push(cells(l));
      }
      i--;
      out.push({ kind: 'table', head: rows[0] ?? [], rows: rows.slice(1) });
      continue;
    }
    const list = OL_ITEM.test(line) ? OL_ITEM : UL_ITEM.test(line) ? UL_ITEM : null;
    if (list) {
      flush();
      const items: string[] = [];
      for (; i < lines.length && list.test(lines[i]!.trim()); i++) items.push(list.exec(lines[i]!.trim())![1]!);
      i--;
      out.push({ kind: list === OL_ITEM ? 'ol' : 'ul', items });
      continue;
    }
    para.push(line);
  }
  flush();
  return out;
}

/** The text of the first-level heading, or '' without one. */
export function titleOf(blocks: readonly Block[]): string {
  for (const b of blocks) if (b.kind === 'h1') return b.text;
  return '';
}

const INLINE = /\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;

/** Bold and links inside one block of text. */
export function renderInline(text: string, links: LinkMode): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    const key = out.length;
    if (m[1] !== undefined) out.push(<strong key={key}>{renderInline(m[1], links)}</strong>);
    else {
      const [label, url] = [m[2]!, m[3]!];
      if (!/^https:\/\//.test(url)) out.push(label);
      else if (links === 'open')
        out.push(
          <a key={key} href={url} target="_blank" rel="noreferrer noopener">
            {label}
          </a>,
        );
      else
        out.push(
          <Fragment key={key}>
            {label}
            {label !== url && <span className="article__url"> ({url})</span>}
          </Fragment>,
        );
    }
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

const SCRIPT = /([_^])(?:\{([^}]*)\}|(\S))/g;

/** A display formula: plain text with `_` / `^` scripts. */
export function renderFormula(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(SCRIPT)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    const body = m[2] ?? m[3]!;
    out.push(m[1] === '_' ? <sub key={out.length}>{body}</sub> : <sup key={out.length}>{body}</sup>);
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** The blocks of an article, the first-level heading left out (the page shows it as its title). */
export function Markdown({ blocks, links }: { blocks: readonly Block[]; links: LinkMode }) {
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.kind) {
          case 'h1':
            return null;
          case 'h2':
            return <h2 key={i}>{renderInline(b.text, links)}</h2>;
          case 'h3':
            return <h3 key={i}>{renderInline(b.text, links)}</h3>;
          case 'p':
            return <p key={i}>{renderInline(b.text, links)}</p>;
          case 'formula':
            return (
              <p key={i} className="article__formula">
                {renderFormula(b.text)}
              </p>
            );
          case 'ol':
          case 'ul': {
            const items = b.items.map((it, j) => <li key={j}>{renderInline(it, links)}</li>);
            return b.kind === 'ol' ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
          }
          case 'table':
            return (
              <div key={i} className="article__table">
                <table>
                  <thead>
                    <tr>
                      {b.head.map((c, j) => (
                        <th key={j}>{renderInline(c, links)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((r, j) => (
                      <tr key={j}>
                        {r.map((c, k) => (
                          <td key={k}>{renderInline(c, links)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </>
  );
}
