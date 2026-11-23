import { expect } from 'chai';
import { NetworkService } from '../services/networkService';
import { NetworkType } from '../types/networks';

describe('NetworkService.resolveRpcUrl', () => {
  const dbUrl = 'https://api.devnet.solana.com';
  const keyedUrl = 'https://example-host.invalid/token-from-config/';
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.SOLANA_RPC_URL_DEVNET;
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.SOLANA_RPC_URL_DEVNET;
    } else {
      process.env.SOLANA_RPC_URL_DEVNET = saved;
    }
  });

  it('uses SOLANA_RPC_URL_DEVNET for solana-devnet when it is set', () => {
    process.env.SOLANA_RPC_URL_DEVNET = keyedUrl;
    expect(NetworkService.resolveRpcUrl(NetworkType.SOLANA_DEVNET, dbUrl)).to.equal(keyedUrl);
  });

  it('falls back to the keyless table value when the variable is unset or empty', () => {
    delete process.env.SOLANA_RPC_URL_DEVNET;
    expect(NetworkService.resolveRpcUrl(NetworkType.SOLANA_DEVNET, dbUrl)).to.equal(dbUrl);
    process.env.SOLANA_RPC_URL_DEVNET = '';
    expect(NetworkService.resolveRpcUrl(NetworkType.SOLANA_DEVNET, dbUrl)).to.equal(dbUrl);
  });

  it('never applies the devnet variable to another network', () => {
    process.env.SOLANA_RPC_URL_DEVNET = keyedUrl;
    const mainnetUrl = 'https://api.mainnet-beta.solana.com';
    expect(NetworkService.resolveRpcUrl(NetworkType.SOLANA_MAINNET, mainnetUrl)).to.equal(
      mainnetUrl,
    );
  });
});
