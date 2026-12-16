import {
  Field,
  Group,
  Provable,
  PublicKey,
  Signature,
  SmartContract,
  State,
  Struct,
  method,
  state,
} from 'o1js';

export class PrivateIncomeWitness extends Struct({
  monthlyIncome: Field,
  timestamp: Field,
  oracleSignature: Signature,
}) {}

export class VerificationSuccessfulEvent extends Struct({
  listingId: Field,
  tenantPublicKey: PublicKey,
  minTimestamp: Field,
}) {}

let activePrivateWitness: PrivateIncomeWitness | null = null;

export function setPrivateIncomeWitness(witness: PrivateIncomeWitness): void {
  activePrivateWitness = witness;
}

export function clearPrivateIncomeWitness(): void {
  activePrivateWitness = null;
}

export async function withPrivateIncomeWitness<T>(
  witness: PrivateIncomeWitness,
  fn: () => Promise<T>
): Promise<T> {
  setPrivateIncomeWitness(witness);
  try {
    return await fn();
  } finally {
    clearPrivateIncomeWitness();
  }
}

export class IncomeMatcher extends SmartContract {
  @state(PublicKey) oraclePublicKey = State<PublicKey>();

  events = {
    VerificationSuccessful: VerificationSuccessfulEvent,
  };

  /**
   * One-time initialization of the trusted Open Banking Oracle public key.
   * Rejects re-initialization once set to prevent unauthorized key rotation.
   */
  @method async initOracle(initialOraclePublicKey: PublicKey) {
    const currentOracle = this.oraclePublicKey.getAndRequireEquals();
    currentOracle
      .equals(PublicKey.empty())
      .assertTrue('Oracle public key is already initialized');
    initialOraclePublicKey
      .equals(PublicKey.empty())
      .assertFalse('Oracle public key cannot be empty');

    this.oraclePublicKey.set(initialOraclePublicKey);
  }

  /**
   * Proves in zero knowledge that:
   * 1. The transaction sender owns tenantPublicKey.
   * 2. The pinned on-chain Oracle signed (monthlyIncome, timestamp, tenantPublicKey).
   * 3. The bank attestation timestamp is >= minTimestamp (freshness check).
   * 4. monthlyIncome >= rentThreshold * 3.
   */
  @method async verifyIncome(
    rentThreshold: Field,
    listingId: Field,
    minTimestamp: Field
  ) {
    const trustedOracle = this.oraclePublicKey.getAndRequireEquals();
    const isOracleEmpty = trustedOracle.equals(PublicKey.empty());
    isOracleEmpty.assertFalse('Trusted oracle public key is not configured');
    const safeOracleKey = Provable.if(
      isOracleEmpty,
      PublicKey.fromGroup(Group.generator),
      trustedOracle
    );

    const sender = this.sender.getAndRequireSignature();

    const witness = Provable.witness(PrivateIncomeWitness, () => {
      if (!activePrivateWitness) {
        throw new Error(
          'Missing PrivateIncomeWitness: call withPrivateIncomeWitness() before proving.'
        );
      }
      return activePrivateWitness;
    });

    const isValidSignature = witness.oracleSignature.verify(safeOracleKey, [
      witness.monthlyIncome,
      witness.timestamp,
      ...sender.toFields(),
    ]);
    isValidSignature.assertTrue('Invalid oracle signature');

    witness.timestamp.assertGreaterThanOrEqual(
      minTimestamp,
      'Income attestation has expired'
    );

    const requiredIncome = rentThreshold.mul(3);
    witness.monthlyIncome.assertGreaterThanOrEqual(
      requiredIncome,
      'Monthly income is below 3x rent threshold'
    );

    this.emitEvent(
      'VerificationSuccessful',
      new VerificationSuccessfulEvent({
        listingId,
        tenantPublicKey: sender,
        minTimestamp,
      })
    );
  }
}
