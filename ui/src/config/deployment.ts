export interface DeploymentConfig {
  network: string;
  graphqlUrl: string;
  archiveUrl: string;
  zkAppAddress: string;
  oraclePublicKey: string;
  deployedAt: string;
}

export const DEPLOYMENT_CONFIG: DeploymentConfig = {
  network: "devnet",
  graphqlUrl: "https://mina-devnet-graphql.aurowallet.com/graphql",
  archiveUrl: "https://api.minascan.io/archive/devnet/v1/graphql",
  zkAppAddress: "B62qq5SSqL8zqKw3nfhTmD3xsQS4qRgSkUSKkzQ2NYRq2FspPWQY4Qx",
  oraclePublicKey: "B62qqCXCeJnXbUekb6RaBAUGfreN8VWgrKePmK7vmK8r4NBLh2weFf7",
  deployedAt: "2026-12-16T21:43:51.652Z",
};
