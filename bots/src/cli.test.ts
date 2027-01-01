// SPDX-License-Identifier: MIT OR Apache-2.0
// Command-line options of the bots: bots per table, strategies, pauses, the networks of `activity`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { activityNetworks, botsPerTable, joinCount, main, parseArgs, recordsByNetwork, thinkMs } from './cli';
import { appNetworkIds } from './config';

describe('--bots-per-table (never more than five bots at a table)', () => {
  it('defaults to five and accepts one to five', () => {
    expect(botsPerTable(parseArgs(['fill']))).toBe(5);
    expect(botsPerTable(parseArgs(['start', '--bots-per-table', '5']))).toBe(5);
    expect(botsPerTable(parseArgs(['start', '--bots-per-table', '2']))).toBe(2);
    expect(botsPerTable(parseArgs(['start', '--bots-per-table=1']))).toBe(1);
  });

  it('refuses more than five, zero and fractions', () => {
    for (const v of ['6', '9', '0', '2.5']) {
      expect(() => botsPerTable(parseArgs(['start', '--bots-per-table', v]))).toThrow(/1\.\.5/);
    }
  });

  it('join --count: one by default, at most five bots at the table', () => {
    expect(joinCount(parseArgs(['join', '--table', '7']))).toBe(1);
    expect(joinCount(parseArgs(['join', '--table', '7', '--count', '3']))).toBe(3);
    expect(joinCount(parseArgs(['join', '--table', '7', '--count', '5']))).toBe(5);
    expect(() => joinCount(parseArgs(['join', '--table', '7', '--count', '6']))).toThrow(/1\.\.5/);
  });
});

// A strategy's name starts with the bot kind it declares at a table;
// `sim-` strategies are for the simulator only and never sit down.
describe('--policy (names carry the bot kind)', () => {
  it('every strategy name starts with its kind or sim-', async () => {
    const { STRATEGIES, strategyKind } = await import('./policy/strategy');
    for (const x of STRATEGIES) {
      expect(x).toMatch(/^(medium|strong|sim)-[a-z]+$/);
      if (x.startsWith('sim-')) expect(() => strategyKind(x)).toThrow(/simulator/);
      else expect(strategyKind(x)).toBe(x.split('-')[0]);
    }
  });

  it('defaults to medium-loose, takes a list, refuses sim- strategies and unknown names', async () => {
    const { policies } = await import('./cli');
    expect(policies(parseArgs(['fill']))).toEqual(['medium-loose']);
    expect(policies(parseArgs(['fill', '--policy', 'medium-tight,strong-exploit']))).toEqual(['medium-tight', 'strong-exploit']);
    expect(() => policies(parseArgs(['fill', '--policy', 'sim-station']))).toThrow(/sparring strategy for `sim` only/);
    expect(() => policies(parseArgs(['fill', '--policy', 'strong']))).toThrow(/not one of/);
    expect(() => policies(parseArgs(['fill', '--policy', 'nonsense']))).toThrow(/not one of/);
  });
});

// No pause before a bot's betting action unless --think asks for one.
describe('--think (no pause by default)', () => {
  it('defaults to no pause, takes one number or a range of seconds', () => {
    expect(thinkMs(parseArgs(['fill']))).toEqual([0, 0]);
    expect(thinkMs(parseArgs(['fill', '--think', '2']))).toEqual([2000, 2000]);
    expect(thinkMs(parseArgs(['fill', '--think', '0.2-0.6']))).toEqual([200, 600]);
  });

  it('starts the next hand at once by default', async () => {
    const { engineOptions } = await import('./cli');
    const { betaNetworkId, testnetNetwork } = await import('./config');
    const o = engineOptions(parseArgs(['fill', '--bots', 'x:PLAYER1']), testnetNetwork(betaNetworkId()));
    expect(o.thinkMs).toEqual([0, 0]);
    expect(o.handPauseMs).toBe(0);
  });

  it('refuses a negative or reversed range', () => {
    for (const v of ['4-1', 'x', '-1']) expect(() => thinkMs(parseArgs(['fill', '--think', v]))).toThrow(/--think/);
  });
});

// The report reads the network with real money too; every other command refuses it.
describe('activity (networks)', () => {
  const ids = (argv: string[]) => activityNetworks(parseArgs(['activity', ...argv])).map((n) => n.id);
  const [beta, real] = appNetworkIds() as [string, string];

  it("reads the app's two networks by default, one with --network", () => {
    expect(ids([])).toEqual([beta, real]);
    expect(ids(['--network', real])).toEqual([real]);
    expect(ids(['--network', beta])).toEqual([beta]);
    expect(() => ids(['--network', 'nowhere'])).toThrow(/unknown network/);
  });

  it('takes --rpc only with the network it belongs to', () => {
    expect(() => ids(['--rpc', 'https://rpc.example.org'])).toThrow(/--network/);
    expect(activityNetworks(parseArgs(['activity', '--network', real, '--rpc', 'https://rpc.example.org']))[0]!.rpcUrls).toEqual(['https://rpc.example.org']);
  });

  it('gives each --record file to the network of its chain', () => {
    const nets = activityNetworks(parseArgs(['activity']));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-rec-'));
    const file = (name: string, chainId: number) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, JSON.stringify({ chainId }));
      return f;
    };
    try {
      const a = file('a.json', nets[0]!.deployment.chainId);
      const b = file('b.json', nets[1]!.deployment.chainId);
      expect(recordsByNetwork([b, a], nets)).toEqual([[a], [b]]);
      expect(() => recordsByNetwork([file('c.json', 1)], nets)).toThrow(/chain 1 is not one of/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves the other commands on test networks', async () => {
    const errors: string[] = [];
    const log = console.error;
    console.error = (m: string) => void errors.push(m);
    try {
      for (const cmd of [['fill'], ['status'], ['join', '--table', '1'], ['leave', '--all']]) expect(await main([...cmd, '--network', real])).toBe(1);
    } finally {
      console.error = log;
    }
    expect(errors).toHaveLength(4);
    for (const e of errors) expect(e).toContain(`${real} is not a test network`);
  });
});
