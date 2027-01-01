// SPDX-License-Identifier: MIT OR Apache-2.0
// Trust Poker bots: command line (README.md). Run through ../cli.mjs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { formatUnits, parseUnits } from 'viem';
import { LocalProver, SeatStatus, enumName, policyFees } from '@trust-poker/core';
import { BOTS_ROOT, appNetworkIds, betaNetworkId, defaultRoster, localNetwork, ownAddresses, readableNetwork, rpcLabel, testnetNetwork, type NetworkConfig } from './config';
import { NotDeployedYet, formatReport, readActivity, windowOf, type ActivityReport, type WindowOptions } from './activity';
import { Engine, dollars, type EngineOptions } from './engine';
import { DEFAULT_FILL, MAX_BOTS_PER_TABLE } from './fill';
import { parseInviteLink } from './invite';
import { Log } from './log';
import { registryAddress } from './names';
import { DAEMON_STRATEGIES, DEFAULT_STRATEGY, STRATEGIES, type StrategyName } from './policy/strategy';
import { cryptoRng, seededRng } from './policy/random';
import { runMatch } from './sim/match';

const RUN_DIR = path.join(BOTS_ROOT, '.run');
const PID_FILE = path.join(RUN_DIR, 'fill.pid');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const HELP = `Trust Poker bots (bots/README.md)

  node bots/cli.mjs fill [options]          run the fill daemon in the foreground (Ctrl-C: bots leave, then exit)
  node bots/cli.mjs start [options]         run the fill daemon in the background (log: bots/.run/fill.log)
  node bots/cli.mjs stop                    stop the background daemon (bots finish their hands and leave)
  node bots/cli.mjs join --table <id> [--seat n] [--buy-in x] [--count n]   (n bots at the table in all, 1..5)
  node bots/cli.mjs join --invite "<invite link>" [--count n]
                                            send bots to one table; they play until no human is seated
  node bots/cli.mjs status                  balances, nicknames, seats, session keys, daemon
  node bots/cli.mjs leave --all [--sweep]   every bot leaves every table (chips back to the owners);
                                            --sweep also returns session-key gas to the owners
  node bots/cli.mjs activity [--hours n | --days n | --week [date] | --from <time> [--to <time>]]
                           [--network <id>] [--record <file,…>] [--no-gas] [--json <file>]
                                            what happened in the window (default: the last 24 hours), a
                                            report per network: test money, then real money (--network:
                                            that one only; --week: Monday 00:00 UTC to now, or the week
                                            of the date): people who came, sat down and played, new ones,
                                            money added, withdrawn, won and lost, gas paid, tables, hands,
                                            chat, bots, burned chips; every core live in the window; read
                                            from the chain only, no keys
  node bots/cli.mjs sim [--players a,b,…] [--deals n] [--seed n] [--stack-bb n]   (any strategy, sim-* too)
                                            strategy tournament off chain (no network, no keys): the
                                            line-up plays duplicate deals (every seat's cards for every
                                            strategy); prints big blinds won per 100 hands

Options:
  --network <id>          a test network of networks/ (default: the beta network of networks/index.json),
                          or local with --deployment <deployment.json> for anvil; activity only reads, so it
                          takes a network with real money too (default: both networks of networks/index.json)
  --bots <ids>            bot identities, comma-separated <file>:<PLAYERn>, <file> an env file of the network
                          (default <id>:PLAYER1,<id>:PLAYER2 and <id>-lobby:PLAYER1..3 if that file exists;
                          ~/.config/trust-poker/<file>.env)
  --policy <names>        ${DAEMON_STRATEGIES.join(' | ')} (default ${DEFAULT_STRATEGY}); the name's
                          prefix is the bot kind declared at the table; a comma list gives the bots of
                          the roster these strategies in turn (e.g. medium-tight,medium-loose)
  --bots-per-table <n>    bots per table at most, 1..5 (default 5, the most allowed; heads-up tables get one;
                          the table's own limits per bot kind apply too)
  --max-players <n>       players per table at most, humans included (default: the table's seats)
  --tables <ids>          fill only these table ids
  --think <s> | <a-b>     pause before a betting action, seconds (default 0: the bot acts as soon as
                          it sees its turn); a range picks a random pause in it
  --idle-leave <s>        leave when no human has been seated this long (default 120)
  --hand-pause <s>        pause between hands before a bot starts the next one (default 0: at once)
  --buy-in-bb <n>         buy-in in big blinds, within the table limits (default 100)
  --top-up-below-bb <n>   top up / rebuy below this stack (default 30)
  --min-gas <amount>      below this much gas per bot (owner + session, in the gas token) join no
                          table and leave a seated one after its hand
                          (default: the network profile's budgets at the current fees)
  --session-gas <amount>  session-key gas target in the gas token (default: the profile's session budget)
  --poll <s>              table poll interval (default 1 on a testnet), --lobby <s> lobby scan (default 10)
  --rps <n>               RPC requests per second for the whole process (default the network
                          profile's rpc.requestsPerSecond, else 3)
  --rpc <urls>            RPC list (default: the network profile's list)
  --names <address>       NameRegistry (default contracts/deployments/<id>-names.json); --no-names: do not register
  --json-log <file>       also write events and transactions (gas, fees, timings) as JSON lines
  --seed <n>              deterministic strategy randomness (tests)
  --verbose               more detail (planner waits, RPC failovers)
`;

type Args = { _: string[]; [k: string]: string | boolean | string[] };

export function parseArgs(argv: string[]): Args {
  const out: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      const next = argv[i + 1];
      if (inline !== undefined) out[k] = inline;
      else if (next !== undefined && !next.startsWith('--')) {
        out[k] = next;
        i++;
      } else out[k] = true;
    } else out._.push(a);
  }
  return out;
}

const str = (a: Args, k: string): string | undefined => (typeof a[k] === 'string' ? (a[k] as string) : undefined);
const num = (a: Args, k: string, d: number): number => {
  const v = str(a, k);
  if (v === undefined) return d;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${k}: not a number: ${v}`);
  return n;
};

/** A bot count option, 1..MAX_BOTS_PER_TABLE (never more than five bots at a table). */
function botLimit(a: Args, k: string, d: number): number {
  const n = num(a, k, d);
  if (!Number.isInteger(n) || n < 1 || n > MAX_BOTS_PER_TABLE) {
    throw new Error(`--${k}: 1..${MAX_BOTS_PER_TABLE} (never more than ${MAX_BOTS_PER_TABLE} bots at a table), got ${str(a, k)}`);
  }
  return n;
}

/** `--bots-per-table` of `fill`/`start`: default and ceiling MAX_BOTS_PER_TABLE. */
export const botsPerTable = (a: Args): number => botLimit(a, 'bots-per-table', MAX_BOTS_PER_TABLE);

/** `--count` of `join`: bots at the table in all, default 1, at most MAX_BOTS_PER_TABLE. */
export const joinCount = (a: Args): number => botLimit(a, 'count', 1);

function network(a: Args): NetworkConfig {
  const rpc = str(a, 'rpc')?.split(',').filter(Boolean);
  const id = str(a, 'network') ?? betaNetworkId();
  if (id === 'local' || id === 'anvil') {
    const dep = str(a, 'deployment');
    if (!dep) throw new Error('--network local needs --deployment <deployment.json>');
    const n = localNetwork(dep);
    return rpc?.length ? { ...n, rpcUrls: rpc } : n;
  }
  return testnetNetwork(id, rpc);
}

/** The networks `activity` reads (never plays on): the one of --network, else the app's two, test money first. */
export function activityNetworks(a: Args): NetworkConfig[] {
  const id = str(a, 'network');
  if (id === 'local' || id === 'anvil') return [network(a)];
  const rpc = str(a, 'rpc')?.split(',').filter(Boolean);
  if (id !== undefined) return [readableNetwork(id, rpc)];
  if (rpc?.length) throw new Error('--rpc: name its network with --network <id> (activity reads several by default)');
  return appNetworkIds().map((x) => readableNetwork(x));
}

/** `--record` files by network: each goes to the network of its chain id. */
export function recordsByNetwork(files: readonly string[], nets: readonly NetworkConfig[]): string[][] {
  const out: string[][] = nets.map(() => []);
  for (const f of files) {
    const { chainId } = JSON.parse(fs.readFileSync(f, 'utf8')) as { chainId?: number };
    const i = nets.findIndex((n) => n.deployment.chainId === chainId);
    if (i < 0) throw new Error(`--record ${f}: chain ${chainId} is not one of ${nets.map((n) => n.id).join(', ')}`);
    out[i]!.push(f);
  }
  return out;
}

/** `--policy <name>[,<name>…]`: the bots' strategies, assigned to the roster in order (cycled). */
export function policies(a: Args): StrategyName[] {
  const list = (str(a, 'policy') ?? DEFAULT_STRATEGY).split(',').filter(Boolean);
  for (const x of list) {
    if (x.startsWith('sim-')) throw new Error(`--policy: ${x} is a sparring strategy for \`sim\` only; the bots play ${DAEMON_STRATEGIES.join(', ')}`);
    if (!(DAEMON_STRATEGIES as readonly string[]).includes(x)) throw new Error(`--policy: ${x} is not one of ${DAEMON_STRATEGIES.join(', ')}`);
  }
  if (!list.length) throw new Error('--policy: at least one strategy');
  return list as StrategyName[];
}

/** `--think`: the pause before a betting action in ms, none by default; `<s>` or `<min>-<max>` seconds. */
export function thinkMs(a: Args): [number, number] {
  const m = /^(\d+(?:\.\d+)?)(?:-(\d+(?:\.\d+)?))?$/.exec(str(a, 'think') ?? '0');
  const lo = Number(m?.[1]);
  const hi = m?.[2] === undefined ? lo : Number(m[2]);
  if (!m || !(hi >= lo)) throw new Error('--think: <seconds> or <min>-<max> seconds');
  return [lo * 1000, hi * 1000];
}

export function engineOptions(a: Args, net: NetworkConfig): EngineOptions {
  const roster = (str(a, 'bots') ?? (net.local ? '' : defaultRoster(net.id).join(','))).split(',').filter(Boolean);
  if (!roster.length) throw new Error('--bots is required on a local chain (e.g. anvil:5,anvil:6)');
  if (new Set(roster).size !== roster.length) throw new Error('--bots lists an identity twice');
  const strategies = policies(a);
  const local = net.local;
  const gasDecimals = net.profile.nativeCurrency.decimals;
  const gasOpt = (k: string) => (str(a, k) === undefined ? undefined : parseUnits(str(a, k)!, gasDecimals));
  const tables = str(a, 'tables');
  const seed = str(a, 'seed');
  const maxPlayers = str(a, 'max-players');
  return {
    network: net,
    roster,
    strategies,
    thinkMs: thinkMs(a),
    pollMs: num(a, 'poll', local ? 0.3 : 1) * 1000,
    lobbyMs: num(a, 'lobby', local ? 2 : 10) * 1000,
    idleLeaveMs: num(a, 'idle-leave', 120) * 1000,
    handPauseMs: num(a, 'hand-pause', 0) * 1000,
    fill: {
      ...DEFAULT_FILL,
      maxBotsPerTable: botsPerTable(a),
      maxPlayers: maxPlayers ? Number(maxPlayers) : null,
      onlyTables: tables ? new Set(tables.split(',').map((x) => BigInt(x).toString())) : null,
    },
    buyInBB: num(a, 'buy-in-bb', 100),
    topUpBelowBB: num(a, 'top-up-below-bb', 30),
    ...(gasOpt('min-gas') !== undefined ? { minGas: gasOpt('min-gas') } : {}),
    ...(gasOpt('session-gas') !== undefined ? { sessionGas: gasOpt('session-gas'), sessionRefillBelow: gasOpt('session-gas')! / 3n } : {}),
    grantBudget: 100_000_000n,
    rps: num(a, 'rps', local ? 50 : (net.profile.rpc.requestsPerSecond ?? 3)),
    names: { registry: a['no-names'] === true && net.local ? null : registryAddress({ id: net.id, local: net.local, chainId: net.deployment.chainId }, str(a, 'names')), register: a['no-names'] !== true },
    // The strong strategy's opponent book per network (public habits per owner address).
    ...(net.local ? {} : { bookFile: path.join(RUN_DIR, `opponents-${net.id}.json`) }),
    rng: seed !== undefined ? seededRng(Number(seed)) : cryptoRng,
  };
}

/** Proofs (PROTOCOL §2: Σ-protocols and the shuffle argument on BLS12-381) run in this process. */
const PROVER_NOTE = 'in process (Σ-protocols, BLS12-381)';

async function makeEngine(a: Args, log: Log): Promise<Engine> {
  const net = network(a);
  const opts = engineOptions(a, net);
  const e = await Engine.create(opts, new LocalProver(), log);
  log.info(`${net.profile.name} · core ${net.deployment.core} · RPC ${net.rpcUrls.map(rpcLabel).join(', ')} · ${opts.rps} req/s · prover: ${PROVER_NOTE} · policy ${opts.strategies.join(',')}`);
  return e;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function daemonPid(): number | null {
  if (!fs.existsSync(PID_FILE)) return null;
  const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  return pid > 0 && pidAlive(pid) ? pid : null;
}

async function printBots(e: Engine, log: Log): Promise<void> {
  for (const b of e.bots) {
    const [own, money, ses, chips] = await Promise.all([e.reader.native(b.owner.address), e.reader.money(b.owner.address), e.reader.native(b.session.address), e.reader.chips(b.owner.address)]);
    const m = e.opts.network.profile.money;
    log.info(
      `${b.label.padEnd(10)} ${b.id.padEnd(14)} ${b.strategy.padEnd(7)} owner ${b.owner.address} ${formatUnits(money, m.decimals)} ${m.symbol} + ${e.gas(own)} · session ${b.session.address} ${e.gas(ses)} · free chips ${chips} (${dollars(chips)})`,
    );
  }
}

/** Ctrl-C / SIGTERM: bots finish their hands and leave; a second signal exits at once. */
function onSignals(e: Engine, log: Log): void {
  let n = 0;
  const handler = (sig: string) => {
    n++;
    if (n === 1) {
      log.info(`${sig}: bots finish their hands and leave the tables (again to exit at once)`);
      e.stopping = true;
    } else {
      log.warn(`${sig} again: exiting now; seated bots may time out and lose their bond penalty`);
      process.exit(130);
    }
  };
  process.on('SIGINT', () => handler('SIGINT'));
  process.on('SIGTERM', () => handler('SIGTERM'));
}

async function cmdFill(a: Args): Promise<number> {
  const other = daemonPid();
  if (other && other !== process.pid) throw new Error(`a fill daemon already runs (pid ${other}); stop it first (node bots/cli.mjs stop)`);
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, `${process.pid}\n`);
  const log = new Log(str(a, 'json-log'));
  log.verbose = a.verbose === true;
  try {
    const e = await makeEngine(a, log);
    onSignals(e, log);
    await e.setupNames();
    await printBots(e, log);
    await e.discover();
    log.info(`fill: watching the lobby every ${e.opts.lobbyMs / 1000} s; up to ${e.opts.fill.maxBotsPerTable} bot(s) per public table with a human; leave after ${e.opts.idleLeaveMs / 1000} s without one`);
    await e.fillLoop();
    const ok = await e.leaveAll();
    e.saveBook();
    log.info(ok ? 'all bots left; bye' : 'some tables still hold bots (hands did not finish in time)');
    log.info(`spent: ${JSON.stringify(e.spentSummary())}`);
    log.info(`rpc: ${JSON.stringify(e.limiter.stats)}`);
    return ok ? 0 : 1;
  } finally {
    log.close();
    if (daemonPid() === process.pid || (fs.existsSync(PID_FILE) && Number(fs.readFileSync(PID_FILE, 'utf8')) === process.pid)) fs.rmSync(PID_FILE, { force: true });
  }
}

async function cmdStart(argv: string[]): Promise<number> {
  const pid = daemonPid();
  if (pid) {
    console.log(`fill daemon already running (pid ${pid}); log: ${path.join(RUN_DIR, 'fill.log')}`);
    return 0;
  }
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const logFile = path.join(RUN_DIR, 'fill.log');
  const out = fs.openSync(logFile, 'a');
  const rest = argv.slice(argv.indexOf('start') + 1);
  if (!rest.includes('--json-log')) rest.push('--json-log', path.join(RUN_DIR, 'fill.jsonl'));
  const child = spawn(process.execPath, [path.join(BOTS_ROOT, 'cli.mjs'), 'fill', ...rest], { detached: true, stdio: ['ignore', out, out], cwd: BOTS_ROOT });
  child.unref();
  for (let i = 0; i < 40 && !daemonPid(); i++) await sleep(250);
  console.log(`fill daemon started (pid ${child.pid}); log: ${logFile}; stop: node bots/cli.mjs stop`);
  return 0;
}

async function cmdStop(): Promise<number> {
  const pid = daemonPid();
  if (!pid) {
    console.log('no fill daemon running');
    return 0;
  }
  process.kill(pid, 'SIGTERM');
  console.log(`stopping the fill daemon (pid ${pid}): bots finish their hands and leave…`);
  const t0 = Date.now();
  while (pidAlive(pid)) {
    await sleep(2000);
    if ((Date.now() - t0) % 30_000 < 2000) console.log(`  still leaving (${Math.round((Date.now() - t0) / 1000)} s); see bots/.run/fill.log`);
    if (Date.now() - t0 > 25 * 60_000) {
      console.log('daemon did not stop within 25 minutes; check the log');
      return 1;
    }
  }
  console.log('fill daemon stopped');
  return 0;
}

async function cmdJoin(a: Args): Promise<number> {
  const log = new Log(str(a, 'json-log'));
  log.verbose = a.verbose === true;
  const invite = str(a, 'invite') ? parseInviteLink(str(a, 'invite')!) : null;
  if (str(a, 'invite') && !invite) throw new Error('--invite: not an invite link (…#/join/<tableId>/<key>)');
  const tableArg = str(a, 'table');
  const tableId = invite?.tableId ?? (tableArg !== undefined ? BigInt(tableArg) : null);
  if (tableId === null) throw new Error('join: --table <id> or --invite "<link>"');
  if (invite && tableArg !== undefined && BigInt(tableArg) !== invite.tableId) throw new Error('--table differs from the invite link');
  const count = joinCount(a);
  try {
    const e = await makeEngine({ ...a, tables: tableId.toString() }, log);
    onSignals(e, log);
    await e.setupNames();
    await e.discover();
    const already = e.bots.filter((b) => b.table === tableId).length;
    const free = e.bots.filter((b) => b.table === null && !b.lowGas);
    let seatArg = str(a, 'seat') !== undefined ? num(a, 'seat', 0) : undefined;
    const buyIn = str(a, 'buy-in') !== undefined ? BigInt(str(a, 'buy-in')!) : undefined;
    for (const b of free.slice(0, Math.max(0, count - already))) {
      try {
        await e.join(b, tableId, { ...(seatArg !== undefined ? { seat: seatArg } : {}), ...(buyIn !== undefined ? { buyIn } : {}), ...(invite ? { invite } : {}) });
      } catch (err) {
        log.warn(`${b.label} t#${tableId} join failed: ${(err as Error).message.split('\n')[0]}`);
      }
      seatArg = undefined; // further bots take the next free seats
    }
    if (!e.runners.size) {
      log.warn('no bot sits at the table');
      return 1;
    }
    log.info(`playing at t#${tableId}; bots leave ${e.opts.idleLeaveMs / 1000} s after the last human left (Ctrl-C to leave now)`);
    await e.idle();
    log.info(`spent: ${JSON.stringify(e.spentSummary())}`);
    return 0;
  } finally {
    log.close();
  }
}

async function cmdStatus(a: Args): Promise<number> {
  const log = new Log();
  const net = network(a);
  const pid = daemonPid();
  console.log(`fill daemon: ${pid ? `running (pid ${pid}, log ${path.join(RUN_DIR, 'fill.log')})` : 'not running'}`);
  console.log(`prover: ${PROVER_NOTE}`);
  const e = await Engine.create(engineOptions(a, net), new LocalProver(), log);
  if (e.opts.names.registry) {
    const { nameRegistryAbi } = await import('./names');
    const names = (await e.pub.readContract({ address: e.opts.names.registry, abi: nameRegistryAbi, functionName: 'namesOf', args: [e.bots.map((b) => b.owner.address)] })) as string[];
    e.bots.forEach((b, i) => {
      if (names[i]) b.label = names[i]!;
    });
  }
  await printBots(e, log);
  const tables = await e.lobby.scan();
  let seated = 0;
  for (const t of tables) {
    t.table.seats.forEach((s, i) => {
      const b = e.bots.find((x) => x.owner.address.toLowerCase() === s.owner.toLowerCase());
      if (!b || s.status === SeatStatus.Empty) return;
      seated++;
      const op = s.operator.toLowerCase() === b.session.address.toLowerCase() ? 'session key' : s.operator.toLowerCase() === b.owner.address.toLowerCase() ? 'owner' : s.operator;
      console.log(
        `  ${b.label} t#${t.tableId} seat ${i}: ${enumName(SeatStatus, s.status)}, stack ${s.stack}, bond ${s.bond}${s.leaveRequested ? ', leaving' : ''} · operator ${op} · blinds ${t.table.params.smallBlind}/${t.table.params.bigBlind} · ${/^0x0{40}$/i.test(t.table.inviteSigner) ? 'public' : 'private'}`,
      );
    });
  }
  const open = e.lobby.open;
  console.log(`${seated} bot seat(s); ${open.length} table(s) with players, ${open.filter((t) => !t.isPrivate).length} public; RPC requests ${e.limiter.stats.requests}`);
  return 0;
}

async function cmdLeave(a: Args): Promise<number> {
  if (a.all !== true) throw new Error('leave: use --all (every bot leaves every table)');
  const pid = daemonPid();
  if (pid && pid !== process.pid) {
    console.log('a fill daemon is running: stopping it first (its bots leave)');
    if ((await cmdStop()) !== 0) return 1;
  }
  const log = new Log(str(a, 'json-log'));
  try {
    const e = await makeEngine(a, log);
    onSignals(e, log);
    const n = await e.discover();
    log.info(n ? `${n} seat(s) to leave` : 'no bot sits at any table');
    const ok = await e.leaveAll();
    if (a.sweep === true) {
      for (const b of e.bots) {
        const bal = await e.reader.native(b.session.address);
        const block = await e.pub.getBlock({ blockTag: 'latest' });
        const fees = policyFees(e.pub.chain.id, block.baseFeePerGas);
        const fee = 21_000n * (fees?.maxFeePerGas ?? (block.baseFeePerGas ?? 0n) * 2n);
        if (bal > fee * 2n) {
          await e.transfer(b, b.session, b.owner.address, bal - fee, 'sweep session gas');
          log.event(b.label, `session gas ${e.gas(bal - fee)} back to the owner`);
        }
      }
    }
    await printBots(e, log);
    return ok ? 0 : 1;
  } finally {
    log.close();
  }
}

/** `activity`: what happened on the app's networks (or the one of --network) over a window, from their logs (activity.ts). */
async function cmdActivity(a: Args): Promise<number> {
  const nets = activityNetworks(a);
  const opt = (k: string) => (a[k] === undefined ? undefined : num(a, k, 0));
  const week = a.week === true ? true : str(a, 'week');
  const window: WindowOptions = {
    ...(opt('hours') !== undefined ? { hours: opt('hours') } : {}),
    ...(opt('days') !== undefined ? { days: opt('days') } : {}),
    ...(week !== undefined ? { week } : {}),
    ...(str(a, 'from') !== undefined ? { from: str(a, 'from') } : {}),
    ...(str(a, 'to') !== undefined ? { to: str(a, 'to') } : {}),
  };
  const several = nets.length > 1;
  // Wrong window options fail once, before any network is read (the local chain has its own clock).
  if (!nets[0]!.local) windowOf(window, Math.floor(Date.now() / 1000));
  const records = recordsByNetwork((str(a, 'record') ?? '').split(',').filter(Boolean), nets);
  const read = await Promise.allSettled(
    nets.map((net, i) =>
      readActivity(net, {
        ...window,
        records: records[i]!,
        gas: a['no-gas'] !== true,
        own: net.local ? [] : ownAddresses(),
        rpcUrls: net.rpcUrls,
        rps: num(a, 'rps', net.local ? 50 : (net.profile.rpc.requestsPerSecond ?? 3)),
        progress: (m) => console.error(`  ${several ? `${net.profile.name}: ` : ''}${m}`),
      }),
    ),
  );
  if (!several && read[0]!.status === 'rejected') throw read[0]!.reason;
  // A network that could not be read does not hide the others' reports, but the command fails.
  const reports: ActivityReport[] = [];
  let failed = false;
  for (const [i, r] of read.entries()) {
    const name = nets[i]!.profile.name;
    if (i) console.log(`\n${'─'.repeat(100)}\n`);
    if (r.status === 'fulfilled') {
      for (const n of r.value.notes) console.error(`  note: ${several ? `${name}: ` : ''}${n}`);
      console.log(formatReport(r.value.report, r.value.input.nameOf));
      reports.push(r.value.report);
    } else if (r.reason instanceof NotDeployedYet) {
      console.log(`Trust Poker activity · ${name}: ${r.reason.message}`);
    } else {
      failed = true;
      console.log(`Trust Poker activity · ${name}: not read`);
      console.error(`error: ${name}: ${(r.reason as Error).message.split('\n')[0]}`);
    }
  }
  const json = str(a, 'json');
  if (json) {
    fs.writeFileSync(json, JSON.stringify(reports, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
    console.error(`  written ${json}`);
  }
  return failed ? 1 : 0;
}

/** `sim`: a duplicate tournament of strategies on the off-chain simulator (src/sim). */
function cmdSim(a: Args): number {
  const players = (str(a, 'players') ?? 'strong-exploit,medium-loose,medium-tight,sim-simple,sim-station,sim-random').split(',').filter(Boolean);
  for (const x of players) {
    if (!(STRATEGIES as readonly string[]).includes(x)) throw new Error(`--players: ${x} is not one of ${STRATEGIES.join(', ')}`);
  }
  if (players.length < 2 || players.length > 9) throw new Error('--players: 2..9 strategies');
  const deals = num(a, 'deals', 200);
  const seed = num(a, 'seed', 1);
  const stackBB = num(a, 'stack-bb', 100);
  const t0 = Date.now();
  let last = 0;
  console.log(`sim: ${players.join(', ')} · ${deals} deals × ${players.length} rotations · ${stackBB} BB stacks · seed ${seed}`);
  const m = runMatch({
    players: players as StrategyName[],
    deals,
    seed,
    stackBB,
    onDeal: (d) => {
      if (Date.now() - last > 5000) {
        last = Date.now();
        process.stdout.write(`  ${d}/${deals} deals\n`);
      }
    },
  });
  console.log(`${m.hands} hands (${Math.round((100 * m.showdowns) / m.hands)} % to showdown) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log('strategy          hands   bb/100    ±95%');
  for (const r of m.rows) console.log(`${r.strategy.padEnd(16)} ${String(r.hands).padStart(6)} ${r.bbPer100.toFixed(1).padStart(8)} ${r.ci95.toFixed(1).padStart(7)}`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  const cmd = a._[0] ?? 'help';
  try {
    switch (cmd) {
      case 'fill':
        return await cmdFill(a);
      case 'start':
        return await cmdStart(argv);
      case 'stop':
        return await cmdStop();
      case 'join':
        return await cmdJoin(a);
      case 'status':
        return await cmdStatus(a);
      case 'leave':
        return await cmdLeave(a);
      case 'activity':
        return await cmdActivity(a);
      case 'sim':
        return cmdSim(a);
      case 'help':
      case '--help':
        console.log(HELP);
        return 0;
      default:
        console.error(`unknown command '${cmd}'\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    console.error(`error: ${(e as Error).message.split('\n')[0]}`);
    if (a.verbose === true) console.error((e as Error).stack);
    return 1;
  }
}
