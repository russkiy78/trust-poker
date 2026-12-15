// SPDX-License-Identifier: MIT OR Apache-2.0
// Casino chips drawn in-house as SVG, and stacks that represent an amount.

export const DENOMS: readonly { value: bigint; color: string; edge: string }[] = [
  { value: 100_000n, color: '#2852b8', edge: '#e8edf8' },
  { value: 25_000n, color: '#178a8c', edge: '#e6f5f5' },
  { value: 5_000n, color: '#d0601d', edge: '#fff1e4' },
  { value: 1_000n, color: '#d6a21e', edge: '#3a2a05' },
  { value: 500n, color: '#6c3fa3', edge: '#f2eafb' },
  { value: 100n, color: '#23272b', edge: '#e9ecef' },
  { value: 25n, color: '#1f8a4c', edge: '#eaf7ef' },
  { value: 5n, color: '#c4352b', edge: '#fdeceb' },
  { value: 1n, color: '#e4e1d8', edge: '#4a5b8f' },
];

/** Greedy split of `amount` into chip columns (largest first), at most `maxColumns`. */
export function chipColumns(amount: bigint, maxColumns = 3, maxPerColumn = 8): { color: string; edge: string; count: number }[] {
  const cols: { color: string; edge: string; count: number }[] = [];
  let left = amount;
  for (const d of DENOMS) {
    if (left <= 0n) break;
    const n = left / d.value;
    if (n > 0n) {
      cols.push({ color: d.color, edge: d.edge, count: Math.min(maxPerColumn, Number(n)) });
      left -= n * d.value;
    }
  }
  return cols.slice(0, maxColumns);
}

export function Chip({ color, edge, size = 22 }: { color: string; edge: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" aria-hidden="true" className="chip">
      <circle cx="20" cy="20" r="19" fill={color} />
      <circle cx="20" cy="20" r="16" fill="none" stroke={edge} strokeWidth="5" strokeDasharray="6.2 10.5" />
      <circle cx="20" cy="20" r="11" fill={color} stroke={edge} strokeOpacity="0.7" strokeWidth="1.4" strokeDasharray="2.2 2" />
      <circle cx="20" cy="20" r="19" fill="none" stroke="rgba(0,0,0,0.38)" strokeWidth="1.2" />
      <ellipse cx="15" cy="12" rx="8" ry="4" fill="#fff" opacity="0.13" />
    </svg>
  );
}

/** Columns of stacked chips for an amount. */
export function ChipStack({ amount, size = 20, maxColumns = 3 }: { amount: bigint; size?: number; maxColumns?: number }) {
  const cols = chipColumns(amount, maxColumns);
  const step = Math.max(2, Math.round(size * 0.16));
  const maxCount = Math.max(1, ...cols.map((c) => c.count));
  return (
    <span className="chipstack" style={{ height: size + step * (maxCount - 1) }} aria-hidden="true">
      {cols.map((c, i) => (
        <span key={i} className="chipstack__col" style={{ width: size, height: size + step * (c.count - 1) }}>
          {Array.from({ length: c.count }, (_, k) => (
            <span key={k} className="chipstack__chip" style={{ bottom: k * step }}>
              <Chip color={c.color} edge={c.edge} size={size} />
            </span>
          ))}
        </span>
      ))}
    </span>
  );
}
