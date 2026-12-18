export interface AuroProvider {
  requestAccounts(): Promise<string[]>;
  sendTransaction(args: {
    transaction: string;
    feePayer?: { fee?: number; memo?: string };
  }): Promise<{ hash: string }>;
}

declare global {
  interface Window {
    mina?: AuroProvider;
  }
}

export interface ConnectedWallet {
  publicKey: string;
  mode: 'auro' | 'demo';
  demoPrivateKey?: string;
}

export function isAuroInstalled(): boolean {
  return typeof window !== 'undefined' && typeof window.mina !== 'undefined';
}

export function getAuroMobileDeepLink(dappUrl: string): string {
  return `https://applink.aurowallet.com/dapp?url=${encodeURIComponent(dappUrl)}`;
}

export async function connectAuroWallet(): Promise<ConnectedWallet> {
  if (!window.mina) {
    throw new Error(
      'Auro Wallet not detected. Open this page in a browser with Auro Wallet installed.'
    );
  }
  const accounts = await window.mina.requestAccounts();
  if (!accounts || accounts.length === 0) {
    throw new Error('No Mina account authorized in Auro Wallet.');
  }
  return { publicKey: accounts[0], mode: 'auro' };
}

export async function broadcastWithAuro(
  provedTransactionJson: string,
  listingId: string
): Promise<string> {
  if (!window.mina) throw new Error('Auro Wallet disconnected.');
  const safeMemo = `ZK-Income #${listingId}`.slice(0, 32);
  const res = await window.mina.sendTransaction({
    transaction: provedTransactionJson,
    feePayer: { fee: 0.1, memo: safeMemo },
  });
  return res.hash;
}
