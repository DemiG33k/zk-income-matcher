export interface VerificationReceipt {
  listingId: string;
  tenantPublicKey: string;
  zkAppAddress: string;
  transactionHash: string;
  verifiedAt: string;
  network: 'local-demo' | 'mina-mesa';
}

const STORAGE_KEY = 'zk_income_matcher_receipts_v1';

export function saveLocalVerificationReceipt(
  receipt: VerificationReceipt
): void {
  const existing = loadLocalVerificationReceipts();
  const filtered = existing.filter(
    (r) =>
      !(
        r.listingId === receipt.listingId &&
        r.tenantPublicKey === receipt.tenantPublicKey
      )
  );
  localStorage.setItem(STORAGE_KEY, JSON.stringify([receipt, ...filtered]));
}

export function loadLocalVerificationReceipts(): VerificationReceipt[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as VerificationReceipt[]) : [];
  } catch {
    return [];
  }
}

export async function checkListingVerificationStatus(params: {
  listingId: string;
  tenantPublicKey?: string;
  zkAppAddress?: string;
  graphqlUrl?: string;
}): Promise<VerificationReceipt | null> {
  const localMatch = loadLocalVerificationReceipts().find(
    (r) =>
      r.listingId === params.listingId &&
      (!params.tenantPublicKey ||
        r.tenantPublicKey === params.tenantPublicKey.trim())
  );
  if (localMatch) {
    return localMatch;
  }

  if (!params.graphqlUrl || !params.zkAppAddress) {
    return null;
  }

  const query = `
    query FetchVerificationEvents($address: String!) {
      events(input: { address: $address }) {
        eventData {
          data
          transactionInfo { hash }
        }
      }
    }
  `;

  try {
    const res = await fetch(params.graphqlUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        variables: { address: params.zkAppAddress },
      }),
    });
    const json = await res.json();
    const blocks = json?.data?.events ?? [];
    for (const blk of blocks) {
      for (const ev of blk.eventData ?? []) {
        const data: string[] = ev.data ?? [];
        if (data[0] === params.listingId) {
          return {
            listingId: params.listingId,
            tenantPublicKey: params.tenantPublicKey ?? 'Verified On-Chain',
            zkAppAddress: params.zkAppAddress,
            transactionHash: ev.transactionInfo?.hash ?? 'on-chain-event',
            verifiedAt: new Date().toISOString(),
            network: 'mina-mesa',
          };
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}
