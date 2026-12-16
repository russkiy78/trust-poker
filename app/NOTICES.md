# Third-party notices — Trust Poker beta client (`app/`)

Everything shipped in `app/dist/` that is not original work of this repository, with its licence.
Checked 2026-12-04 against `app/package.json`, `client/core/package.json`, the licence fields of the
installed packages and the build output.

## Fonts

| Asset | Version | Licence | Source | Notes |
|---|---|---|---|---|
| Inter (variable, weight axis), subsets latin, latin-ext, cyrillic, cyrillic-ext, greek, greek-ext, vietnamese | `@fontsource-variable/inter` 5.3.0 | SIL Open Font License 1.1 | https://github.com/rsms/inter (licence: https://github.com/rsms/inter/blob/master/LICENSE.txt), packaged by https://fontsource.org/fonts/inter | "Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter)". The full licence text ships with the build as `licenses/Inter-OFL-1.1.txt` (from `public/licenses/`, identical to the npm package's `LICENSE`). The font files are bundled unmodified. |

## JavaScript runtime dependencies

Bundled into `app/dist/`:

| Package | Version | Licence | Where |
|---|---|---|---|
| react, react-dom, scheduler | 19.3.1 / 19.3.1 / 0.28.0 | MIT | main bundle |
| viem, with the parts of its dependencies the build uses (ox, abitype, @noble/*, @scure/*) | 2.58.10 | MIT | main bundle |
| @trust-poker/core (`client/core`) | — | MIT OR Apache-2.0 (this repository) | main bundle, prover worker |
| @noble/curves (BLS12-381, secp256k1, hash-to-curve), @noble/hashes | 2.5.0 / 2.5.0 | MIT | main bundle and prover worker (via the core) |
| @tauri-apps/api | 2.13.0 | Apache-2.0 OR MIT | desktop adapter chunk (loaded only in the shell) |
| @fontsource-variable/inter | 5.3.0 | OFL-1.1 | fonts (see above) |

Every bundled package is under MIT, Apache-2.0 OR MIT, or (the font) OFL-1.1; the build contains
no copyleft code. The project itself is under MIT OR Apache-2.0 (`NOTICE`).

Development-only packages (Vite, @vitejs/plugin-react, vitest, TypeScript, playwright-core, type
definitions) are not part of the build output.

## Artwork, sounds and symbols

No third-party artwork or audio is used. The following are drawn in-house as SVG in this
repository:

- playing-card faces, suit symbols, court-card headpieces and the card back
  (`src/ui/cards/PlayingCard.tsx`, `src/ui/cards/Suit.tsx`);
- casino chips and chip stacks (`src/ui/cards/Chips.tsx`);
- line icons (`src/ui/kit/Icon.tsx`), the logo and favicon (`src/ui/kit/kit.tsx`, `public/favicon.svg`);
- identicon avatars generated from addresses (`src/ui/kit/kit.tsx`).

Table sounds are synthesized at run time with the Web Audio API (`src/ui/sfx.ts`); no audio files
are shipped. The table chat's reactions are Unicode emoji drawn by the system's fonts; no emoji
images are shipped.

Product, service and network names in UI text (MetaMask, Rabby, Nostr; from the network profile:
the network, its tokens and faucets, e.g. Plasma, USDC, Circle, OpenFaucet) are used only to name
compatible software, networks and services; no logos are included.
