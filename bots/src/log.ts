// SPDX-License-Identifier: MIT OR Apache-2.0
// Concise logging: one line per event per bot ("bot_ace t#7 h#3 call 20"), never keys. With
// --json-log every event and every transaction also goes to a JSON-lines file (gas, fee, proving,
// send and inclusion times) for cost reports.
import fs from 'node:fs';
import path from 'node:path';

export interface TxEntry {
  bot: string;
  table: string | null;
  hand: string | null;
  fn: string;
  hash: string;
  block: string;
  gasUsed: string;
  /** Fee in the gas token's native units (gasUsed × effectiveGasPrice), when the receipt was read. */
  feeWei: string | null;
  provingMs: number;
  sendMs: number;
}

const stamp = () => new Date().toISOString().slice(11, 19);

const asJson = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));

export class Log {
  private file: number | null = null;
  verbose = false;

  constructor(jsonFile?: string) {
    if (jsonFile) {
      fs.mkdirSync(path.dirname(path.resolve(jsonFile)), { recursive: true });
      this.file = fs.openSync(jsonFile, 'a');
    }
  }

  private json(kind: string, x: Record<string, unknown>) {
    if (this.file !== null) fs.writeSync(this.file, `${asJson({ at: new Date().toISOString(), kind, ...x })}\n`);
  }

  /** "bot_ace t#7 h#3 call 20". */
  event(who: string, msg: string, ctx: { table?: bigint | null; hand?: bigint | null } = {}, data: Record<string, unknown> = {}): void {
    const where = `${ctx.table !== undefined && ctx.table !== null ? ` t#${ctx.table}` : ''}${ctx.hand ? ` h#${ctx.hand}` : ''}`;
    console.log(`${stamp()} ${who}${where} ${msg}`);
    this.json('event', { who, table: ctx.table ?? null, hand: ctx.hand ?? null, msg, ...data });
  }

  info(msg: string, data: Record<string, unknown> = {}): void {
    console.log(`${stamp()} ${msg}`);
    this.json('info', { msg, ...data });
  }

  warn(msg: string, data: Record<string, unknown> = {}): void {
    console.warn(`${stamp()} WARN ${msg}`);
    this.json('warn', { msg, ...data });
  }

  debug(msg: string): void {
    if (this.verbose) console.log(`${stamp()} · ${msg}`);
  }

  tx(t: TxEntry): void {
    this.json('tx', t as unknown as Record<string, unknown>);
    if (this.verbose) console.log(`${stamp()} · ${t.bot} ${t.fn} gas ${t.gasUsed} send ${(t.sendMs / 1000).toFixed(1)} s`);
  }

  close(): void {
    if (this.file !== null) fs.closeSync(this.file);
    this.file = null;
  }
}
