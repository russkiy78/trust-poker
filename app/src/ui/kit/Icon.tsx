// SPDX-License-Identifier: MIT OR Apache-2.0
// In-house line icons (24 × 24, stroke = currentColor).
import type { SVGProps } from 'react';

const PATHS = {
  wallet: 'M3 7.5A2.5 2.5 0 0 1 5.5 5H18a1 1 0 0 1 1 1v2M3 7.5V17a2 2 0 0 0 2 2h14a1 1 0 0 0 1-1v-3M3 7.5A2 2 0 0 0 5 9.5h14a1 1 0 0 1 1 1V15m0 0h-4a2 2 0 0 1 0-4h4',
  key: 'M7.5 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7Zm3.5-3.5h10m-3 0v3m-3.5-3v2',
  plus: 'M12 5v14M5 12h14',
  download: 'M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19h14',
  shield: 'M12 3 5 6v5.5c0 4.1 2.9 7.9 7 9 4.1-1.1 7-4.9 7-9V6l-7-3Zm-3 9 2.2 2.2L15.5 10',
  cpu: 'M8 8h8v8H8zM5 9.5h3M5 14.5h3M16 9.5h3M16 14.5h3M9.5 5v3M14.5 5v3M9.5 16v3M14.5 16v3',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  x: 'M6 6l12 12M18 6 6 18',
  alert: 'M12 4 2.8 19.5h18.4L12 4Zm0 6v4.5m0 2.5h.01',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-11v6m0-9h.01',
  copy: 'M9 9h10v10H9zM15 9V5H5v10h4',
  refresh: 'M20 11a8 8 0 0 0-14.6-4.5L4 8m0-4v4h4m-4 5a8 8 0 0 0 14.6 4.5L20 16m0 4v-4h-4',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6z',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-9-9h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z',
  settings:
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a7.4 7.4 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7.6 7.6 0 0 0-2-1.2L14.5 3h-4l-.4 2.6a7.6 7.6 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7.6 7.6 0 0 0 2 1.2l.4 2.6h4l.4-2.6a7.6 7.6 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2Z',
  help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-2.5-11.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.7m0 3h.01',
  history: 'M3.5 12a8.5 8.5 0 1 0 2.5-6M3 4v4h4m5-1v5l3.5 2',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  external: 'M14 4h6v6m0-6-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  chevronDown: 'm6 9 6 6 6-6',
  chevronRight: 'm9 6 6 6-6 6',
  chevronLeft: 'm15 6-6 6 6 6',
  arrowUp: 'M12 19V5m0 0-6 6m6-6 6 6',
  arrowDown: 'M12 5v14m0 0-6-6m6 6 6-6',
  logout: 'M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4M6 12h10',
  pause: 'M9 6v12M15 6v12',
  play: 'M8 5.5v13l10-6.5-10-6.5Z',
  coins: 'M9 10c3.3 0 6-1.1 6-2.5S12.3 5 9 5 3 6.1 3 7.5 5.7 10 9 10Zm-6-2.5v4C3 12.9 5.7 14 9 14s6-1.1 6-2.5v-4M3 11.5v4C3 16.9 5.7 18 9 18c1.2 0 2.3-.1 3.2-.4M15 13c3.3 0 6-1.1 6-2.5S18.3 8 15 8m6 2.5v4c0 1.4-2.7 2.5-6 2.5-1.2 0-2.3-.1-3.2-.4M21 14.5v4c0 1.4-2.7 2.5-6 2.5s-6-1.1-6-2.5v-1',
  fuel: 'M5 20V5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v15M3.5 20h12M5 10h9m0 1h2a1.5 1.5 0 0 1 1.5 1.5V16a1.5 1.5 0 0 0 3 0V9l-3-3',
  memory: 'M4 7h16v10H4zM8 7v10M12 7v10M16 7v10M4 20v-3M20 20v-3M8 4v3M16 4v3',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Zm9.5 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 1 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 1 0 5.7 5.7l1-1',
  users: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm-6 9c0-3.3 2.7-6 6-6s6 2.7 6 6M16 4.2a3.5 3.5 0 0 1 0 6.6M18 14.3c1.8.9 3 2.9 3 5.2',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-13v4.5l3 2',
  zap: 'M13 3 4.5 13.5H11L10 21l8.5-10.5H12L13 3Z',
  volume: 'M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Zm12 -1a4.5 4.5 0 0 1 0 7m2.5-10a8 8 0 0 1 0 13',
  volumeOff: 'M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Zm11.5-.5 6 6m0-6-6 6',
  trash: 'M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13',
  sliders: 'M4 6h10m4 0h2M4 12h4m4 0h8M4 18h12m4 0h0M14 4v4M8 10v4M16 16v4',
  chat: 'M4.5 5.5h15v10h-9l-4.5 3.5v-3.5h-1.5v-10Z',
  bot: 'M7 9h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Zm5-4v4m0-4h.01M9.5 13h.01M14.5 13h.01M10 16h4M3 13v2M21 13v2',
  send: 'M4 12 20 4l-4 16-4.5-6.5L4 12Zm7.5 1.5L20 4',
  spade: 'M12 3s-7 5.2-7 9.6c0 2.2 1.6 3.9 3.6 3.9 1.4 0 2.5-.7 3.1-1.6-.2 1.8-1 3.1-2.4 4.6h5.4c-1.4-1.5-2.2-2.8-2.4-4.6.6.9 1.7 1.6 3.1 1.6 2 0 3.6-1.7 3.6-3.9C19 8.2 12 3 12 3Z',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 18, ...rest }: { name: IconName; size?: number } & Omit<SVGProps<SVGSVGElement>, 'name'>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
