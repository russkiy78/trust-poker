// SPDX-License-Identifier: MIT OR Apache-2.0
// Client log and "Copy diagnostics" (docs/TESTER_GUIDE.md §8): versions, config without secrets,
// environment, prover mode, RPC state, the last ~50 log lines and recent transaction hashes.
// Built only from fields that cannot hold secrets: never private keys, the master secret, grant
// signatures or invite keys. Log lines are written by the app itself and never contain them; as a
// second line of defence every 0x-prefixed 64-hex string that is not a known transaction hash is
// masked.
import type { AppConfig } from '../config/config';

export interface LogLine {
  t: number;
  level: 'info' | 'warn' | 'error';
  text: string;
}

export class ClientLog {
  private lines: LogLine[] = [];
  readonly txs: { t: number; hash: string; label: string; status: string }[] = [];
  readonly rpcErrors: { t: number; text: string }[] = [];

  constructor(private readonly max = 200) {}

  add(level: LogLine['level'], text: string): void {
    this.lines.push({ t: Date.now(), level, text: text.slice(0, 500) });
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
    if (level !== 'info') console[level === 'warn' ? 'warn' : 'error'](`[trust-poker] ${text}`);
  }

  tx(hash: string, label: string, status: string): void {
    this.txs.push({ t: Date.now(), hash, label, status });
    if (this.txs.length > 30) this.txs.shift();
  }

  rpcError(text: string): void {
    this.rpcErrors.push({ t: Date.now(), text: text.slice(0, 300) });
    if (this.rpcErrors.length > 10) this.rpcErrors.shift();
  }

  last(n = 50): LogLine[] {
    return this.lines.slice(-n);
  }
}

export interface DiagnosticsInput {
  config: AppConfig | null;
  userAgent: string;
  shell: 'web' | 'desktop';
  proverMode: string;
  rpcInUse: readonly string[];
  owner: string | null;
  session: string | null;
  walletKind: string | null;
  openTable: string | null;
  /** Per table: hand state, planner waiting reasons, in-flight action keys, last read error. */
  tables?: readonly string[];
  /** Lobby chat relays and their state (CLIENT §4.3), or undefined: no chat in config.json. */
  chat?: string;
  log: ClientLog;
  now?: number;
}

const iso = (t: number) => new Date(t).toISOString();

/** Masks 0x + 64 hex strings except the given allowed values (transaction hashes). */
export function maskLongHex(text: string, allowed: ReadonlySet<string>): string {
  return text.replace(/0x[0-9a-fA-F]{64}/g, (m) => (allowed.has(m.toLowerCase()) ? m : '0x<64 hex masked>'));
}

/**
 * Masks the path, query and credentials of every URL that is not one of `publicUrls` (or below
 * one): a custom RPC endpoint may carry an API key in its path or query. The origin stays, so a
 * report still shows which provider failed.
 */
export function maskUrls(text: string, publicUrls: readonly string[]): string {
  const pub = publicUrls.filter((u) => /^[a-z]+:\/\//i.test(u)).map((u) => u.replace(/\/+$/, ''));
  return text.replace(/\b(?:https?|wss?):\/\/[^\s,'"<>()[\]{}]+/gi, (raw) => {
    // Punctuation right after a URL ("…/v2/key: rate limited") belongs to the sentence.
    const end = /[.:;!?]+$/.exec(raw);
    const url = end ? raw.slice(0, end.index) : raw;
    const tail = end ? end[0] : '';
    if (pub.some((p) => url === p || url === `${p}/` || url.startsWith(`${p}/`))) return raw;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return `<url masked>${tail}`;
    }
    const hidden = (u.pathname !== '' && u.pathname !== '/') || u.search !== '' || u.hash !== '' || u.username !== '' || u.password !== '';
    return `${u.protocol}//${u.host}${hidden ? '/<masked>' : ''}${tail}`;
  });
}

export function buildDiagnostics(d: DiagnosticsInput): string {
  const c = d.config;
  const lines = [
    '# Trust Poker diagnostics',
    `time: ${iso(d.now ?? Date.now())}`,
    `build: ${c?.build?.version ? `v${c.build.version} ` : ''}${c?.build?.commit || 'dev'}`,
    `shell: ${d.shell}`,
    `user agent: ${d.userAgent}`,
    `prover: ${d.proverMode}`,
    '',
    '## config (public values)',
    c
      ? [
          `network: ${c.network.name} (chain ${c.network.chainId})`,
          `rpc list: ${c.network.rpcUrls.join(', ')}`,
          `core: ${c.deployment.core}`,
          `bank: ${c.deployment.bank}`,
          `startBlock: ${c.deployment.startBlock}`,
          `verifiers: sigma ${c.deployment.verifiers.sigma}, shuffle ${c.deployment.verifiers.shuffle}`,
        ].join('\n')
      : 'not loaded',
    '',
    '## session',
    `wallet: ${d.walletKind ?? 'none'}`,
    `owner address: ${d.owner ?? '-'}`,
    `session address: ${d.session ?? '-'}`,
    `open table: ${d.openTable ?? '-'}`,
    '',
    '## tables',
    ...(d.tables ?? []),
    '',
    '## chat',
    `relays: ${d.chat ?? 'off'}`,
    '',
    '## RPC',
    `in use: ${d.rpcInUse.join(' → ') || '-'}`,
    ...d.log.rpcErrors.map((e) => `${iso(e.t)} ${e.text}`),
    '',
    '## recent transactions',
    ...d.log.txs.map((x) => `${iso(x.t)} ${x.status} ${x.label} ${x.hash}`),
    '',
    '## log (last 50)',
    ...d.log.last(50).map((l) => `${iso(l.t)} ${l.level} ${l.text}`),
  ];
  const allowed = new Set(d.log.txs.map((x) => x.hash.toLowerCase()));
  // URLs of config.json are public; any other (custom RPC) keeps only its origin.
  const publicUrls = c ? [...c.network.rpcUrls, c.network.explorerUrl ?? '', ...c.network.faucets.map((f) => f.url), ...(c.chat?.relays ?? [])] : [];
  return maskUrls(maskLongHex(lines.join('\n'), allowed), publicUrls);
}
