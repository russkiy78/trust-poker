// SPDX-License-Identifier: MIT OR Apache-2.0
// Browser wallet requests (wallets.ts): reconnecting once when the wallet answers 4100.
import { describe, expect, it } from 'vitest';
import type { EIP1193Provider } from 'viem';
import { reauthorizing } from './wallets';

const unauthorized = () => Object.assign(new Error('The requested method and/or account has not been authorized by the user.'), { code: 4100 });

/** A provider that answers `method` with the queued outcomes (Error = rejection) and logs every call. */
function fakeProvider(outcomes: Record<string, unknown[]>) {
  const calls: { method: string; params?: unknown }[] = [];
  const provider = {
    request: async (args: { method: string; params?: unknown }) => {
      calls.push(args);
      const next = outcomes[args.method]?.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    },
  } as unknown as EIP1193Provider;
  return { provider, calls };
}

describe('reauthorizing (4100: site not authorized for the account or network)', () => {
  // Regression: a site connected to MetaMask on another network got 4100 for setName on the
  // beta network.
  it('asks to reconnect, switches to the network and sends the request once more', async () => {
    const { provider, calls } = fakeProvider({ eth_sendTransaction: [unauthorized(), '0xhash'] });
    const request = reauthorizing(provider, 9746);
    await expect(request({ method: 'eth_sendTransaction', params: [{}] } as never)).resolves.toBe('0xhash');
    expect(calls.map((c) => c.method)).toEqual(['eth_sendTransaction', 'wallet_requestPermissions', 'wallet_switchEthereumChain', 'eth_sendTransaction']);
    expect(calls[1]!.params).toEqual([{ eth_accounts: {} }]);
    expect(calls[2]!.params).toEqual([{ chainId: '0x2612' }]);
  });

  it('gives up after one retry, and passes other errors through untouched', async () => {
    const twice = fakeProvider({ eth_signTypedData_v4: [unauthorized(), unauthorized()] });
    await expect(reauthorizing(twice.provider, 9746)({ method: 'eth_signTypedData_v4', params: [] } as never)).rejects.toMatchObject({ code: 4100 });
    expect(twice.calls.filter((c) => c.method === 'wallet_requestPermissions')).toHaveLength(1);

    const rejected = fakeProvider({ eth_sendTransaction: [Object.assign(new Error('User rejected the request.'), { code: 4001 })] });
    await expect(reauthorizing(rejected.provider, 9746)({ method: 'eth_sendTransaction', params: [{}] } as never)).rejects.toMatchObject({ code: 4001 });
    expect(rejected.calls.map((c) => c.method)).toEqual(['eth_sendTransaction']);
  });

  it('never retries the reconnection requests themselves', async () => {
    const { provider, calls } = fakeProvider({ wallet_switchEthereumChain: [unauthorized()] });
    await expect(reauthorizing(provider, 9746)({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x2612' }] } as never)).rejects.toMatchObject({ code: 4100 });
    expect(calls).toHaveLength(1);
  });

  it('a declined reconnection ends the request with the wallet error', async () => {
    const { provider } = fakeProvider({ eth_sendTransaction: [unauthorized()], wallet_requestPermissions: [Object.assign(new Error('User rejected the request.'), { code: 4001 })] });
    await expect(reauthorizing(provider, 9746)({ method: 'eth_sendTransaction', params: [{}] } as never)).rejects.toMatchObject({ code: 4001 });
  });
});
