// SPDX-License-Identifier: MIT OR Apache-2.0
// Lobby (TEST_UI.md §4.1): table list (2 s refresh) and the create-table form.
import { useEffect, useState } from 'react';
import { decodeEventLog, type Hex } from 'viem';
import { NO_GRANT, iTrustPokerAbi } from '@trust-poker/core';
import { inviteLink, newInviteKey } from '@trust-poker/core';
import { defaultParams } from '@trust-poker/core';
import type { TableSummary } from '@trust-poker/core';
import { HandState, SeatStatus, TableMode, ZERO_ADDRESS, enumName, isZeroAddress, type TableParams } from '@trust-poker/core';
import { useEnv } from './env';
import { chips } from './format';
import { log } from './log';

const INVITE_STORE = 'trust-poker.invites';

function storeInviteKey(tableId: bigint, key: Hex): void {
  try {
    const all = JSON.parse(localStorage.getItem(INVITE_STORE) ?? '{}') as Record<string, string>;
    all[tableId.toString()] = key;
    localStorage.setItem(INVITE_STORE, JSON.stringify(all));
  } catch {
    // localStorage unavailable
  }
}

export function loadInviteKey(tableId: bigint): Hex | null {
  try {
    const all = JSON.parse(localStorage.getItem(INVITE_STORE) ?? '{}') as Record<string, string>;
    return (all[tableId.toString()] as Hex | undefined) ?? null;
  } catch {
    return null;
  }
}

function TableList() {
  const { source, deployment } = useEnv();
  const defaultTable = deployment?.kind === 'deployed' ? deployment.file.defaultTableId : undefined;
  const [tables, setTables] = useState<TableSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const poll = () =>
      source.listTables().then(
        (t) => live && (setTables(t), setError(null)),
        (e: Error) => live && setError(e.message.split('\n')[0] ?? 'error'),
      );
    void poll();
    const t = setInterval(poll, 2000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [source]);

  return (
    <section>
      <h2>Tables</h2>
      {error && <p className="bad">{error}</p>}
      {tables === null ? (
        <p>loading…</p>
      ) : tables.length === 0 ? (
        <p>No tables yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Table</th>
              <th>Blinds</th>
              <th>Seats</th>
              <th>Mode</th>
              <th>Access</th>
              <th>Hand</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tables.map(({ tableId, table, handState }) => {
              const p = table.params;
              const taken = table.seats.filter((s, i) => i < p.maxSeats && s.status !== SeatStatus.Empty).length;
              return (
                <tr key={tableId.toString()}>
                  <td>
                    #{tableId.toString()}
                    {defaultTable !== undefined && BigInt(defaultTable) === tableId && <span className="muted"> (deploy default)</span>}
                  </td>
                  <td>
                    {chips(p.smallBlind)}/{chips(p.bigBlind)}
                  </td>
                  <td>
                    {taken}/{p.maxSeats}
                  </td>
                  <td>{enumName(TableMode, p.mode)}</td>
                  <td>{isZeroAddress(table.inviteSigner) ? 'public' : 'private'}</td>
                  <td>{enumName(HandState, handState)}</td>
                  <td>
                    <a href={`#/table/${tableId}`}>Open</a>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

function CreateTable() {
  const env = useEnv();
  const d = defaultParams();
  const [f, setF] = useState({
    maxSeats: 2,
    smallBlind: '1',
    bigBlind: '2',
    minBuyIn: '100',
    maxBuyIn: '400',
    // PROTOCOL §6.1: resilient is the default; a hand of two players is strict either way.
    mode: TableMode.Resilient as number,
    priv: false,
    ...d.timeouts,
  });
  const [advanced, setAdvanced] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));

  const submit = async () => {
    const bb = BigInt(f.bigBlind);
    const invite = f.priv ? newInviteKey() : null;
    const params: TableParams = {
      ...defaultParams({ bigBlind: bb }),
      mode: f.mode as TableMode,
      maxSeats: f.maxSeats,
      smallBlind: BigInt(f.smallBlind),
      minBuyIn: BigInt(f.minBuyIn),
      maxBuyIn: BigInt(f.maxBuyIn),
      timeouts: { keyGen: f.keyGen, shuffleRound: f.shuffleRound, dealHole: f.dealHole, action: f.action, reveal: f.reveal },
      inviteSigner: invite?.signer ?? ZERO_ADDRESS,
    };
    try {
      // Direct mode (PROTOCOL §4.1): the sender is the host; no bots, no chat (the defaults).
      const r = await env.sendCore('createTable', [params, NO_GRANT, '0x'], 'createTable');
      const receipt = await env.clients.publicClient.getTransactionReceipt({ hash: r.hash });
      for (const l of receipt.logs) {
        try {
          const ev = decodeEventLog({ abi: iTrustPokerAbi, data: l.data, topics: l.topics });
          if (ev.eventName === 'TableCreated') {
            const tableId = (ev.args as { tableId: bigint }).tableId;
            if (invite) {
              storeInviteKey(tableId, invite.privateKey);
              setLink(inviteLink(tableId, invite.privateKey));
            }
            log.add({ kind: 'info', text: `table #${tableId} created` });
          }
        } catch {
          // other log
        }
      }
    } catch {
      // logged by sendCore
    }
  };

  const num = (k: keyof typeof f) => (
    <input type="number" value={String(f[k])} onChange={(e) => set(k, typeof f[k] === 'number' ? Number(e.target.value) : e.target.value)} />
  );

  return (
    <section>
      <h2>Create table</h2>
      <div className="form-grid">
        <label>Max seats {num('maxSeats')}</label>
        <label>Small blind {num('smallBlind')}</label>
        <label>Big blind {num('bigBlind')}</label>
        <label>Min buy-in {num('minBuyIn')}</label>
        <label>Max buy-in {num('maxBuyIn')}</label>
        <label>
          Mode{' '}
          <select value={f.mode} onChange={(e) => set('mode', Number(e.target.value))}>
            <option value={TableMode.Resilient}>resilient (key escrow, §6.13)</option>
            <option value={TableMode.Strict}>strict (new deck, §9)</option>
          </select>
        </label>
        <label>
          <input type="checkbox" checked={f.priv} onChange={(e) => set('priv', e.target.checked)} /> private (invite link)
        </label>
      </div>
      <button className="link" onClick={() => setAdvanced((a) => !a)}>
        {advanced ? 'hide' : 'show'} advanced (timeouts, s)
      </button>
      {advanced && (
        <div className="form-grid">
          <label>KeyGen {num('keyGen')}</label>
          <label>Shuffle round {num('shuffleRound')}</label>
          <label>DealHole {num('dealHole')}</label>
          <label>Action {num('action')}</label>
          <label>Reveal/Runout/Showdown/recovery/new deck step {num('reveal')}</label>
        </div>
      )}
      <p>
        <button disabled={env.mock} title={env.mock ? 'no deployed core (mock mode)' : ''} onClick={() => void submit()}>
          Create
        </button>{' '}
        {env.mock && <span className="muted">needs the deployed core (web/scripts/dev.sh)</span>}
      </p>
      {link && (
        <p>
          Invite link (host keeps the key in localStorage): <code>{link}</code>
        </p>
      )}
    </section>
  );
}

export function Lobby() {
  return (
    <>
      <TableList />
      <CreateTable />
    </>
  );
}
