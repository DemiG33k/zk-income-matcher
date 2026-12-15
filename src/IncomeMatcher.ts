import {
  Field,
  SmartContract,
  method,
  PublicKey,
  Signature,
  Struct,
  Provable,
} from 'o1js';

export class VerificationSuccessfulEvent extends Struct({
  listingId: Field,
  tenantPublicKey: PublicKey,
}) {}

export class PrivateIncomeWitness extends Struct({
  monthlyIncome: Field,
  timestamp: Field,
  oracleSignature: Signature,
}) {}

let activeWitness: PrivateIncomeWitness | null = null;

export function setPrivateIncomeWitness(witness: PrivateIncomeWitness): void {
  activeWitness = witness;
}

export function clearPrivateIncomeWitness(): void {
  activeWitness = null;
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
  events = {
    VerificationSuccessful: VerificationSuccessfulEvent,
  };

  @method async verifyIncome(
    rentThreshold: Field,
    listingId: Field,
    oraclePublicKey: PublicKey
  ) {
    const { monthlyIncome, timestamp, oracleSignature } = Provable.witness(
      PrivateIncomeWitness,
      () => {
        if (!activeWitness) {
          throw new Error(
            'PrivateIncomeWitness is not set. Wrap proving in withPrivateIncomeWitness().'
          );
        }
        return activeWitness;
      }
    );

    const tenantPublicKey = this.sender.getAndRequireSignature();

    const isValidOracleSig = oracleSignature.verify(oraclePublicKey, [
      monthlyIncome,
      timestamp,
      ...tenantPublicKey.toFields(),
    ]);
    isValidOracleSig.assertTrue('Invalid oracle income signature');
    timestamp.assertGreaterThan(Field(0));

    const maxCurrencyBound = Field(1n << 64n);
    monthlyIncome.assertLessThan(maxCurrencyBound);
    rentThreshold.assertLessThan(maxCurrencyBound);

    const requiredIncome = rentThreshold.mul(3);
    monthlyIncome.assertGreaterThanOrEqual(requiredIncome);

    this.emitEvent(
      'VerificationSuccessful',
      new VerificationSuccessfulEvent({
        listingId,
        tenantPublicKey,
      })
    );
  }
}
