// SPDX-License-Identifier: MIT OR Apache-2.0
// Per-tab log: contract events of the current hand and own transactions (TEST_UI.md §4.2).
import { useSyncExternalStore } from 'react';

export interface LogEntry {
  id: number;
  time: Date;
  kind: 'event' | 'tx' | 'info' | 'error';
  text: string;
  status?: 'pending' | 'success' | 'reverted' | 'failed' | 'harmless';
  gasUsed?: bigint;
  provingMs?: number;
  /** Dedupe key for chain events (txHash:logIndex). */
  key?: string;
}

class LogStore {
  private entries: LogEntry[] = [];
  private keys = new Set<string>();
  private listeners = new Set<() => void>();
  private nextId = 1;

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  snapshot = () => this.entries;

  add(e: Omit<LogEntry, 'id' | 'time'> & { time?: Date }): number {
    if (e.key) {
      if (this.keys.has(e.key)) return -1;
      this.keys.add(e.key);
    }
    const id = this.nextId++;
    this.entries = [...this.entries.slice(-499), { time: new Date(), ...e, id }];
    this.emit();
    return id;
  }

  update(id: number, patch: Partial<LogEntry>): void {
    this.entries = this.entries.map((e) => (e.id === id ? { ...e, ...patch } : e));
    this.emit();
  }

  clear(): void {
    this.entries = [];
    this.keys.clear();
    this.emit();
  }

  private emit() {
    for (const l of this.listeners) l();
  }
}

export const log = new LogStore();

export function useLog(): LogEntry[] {
  return useSyncExternalStore(log.subscribe, log.snapshot);
}
