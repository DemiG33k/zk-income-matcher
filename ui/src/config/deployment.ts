export interface DeploymentConfig {
  network: string;
  graphqlUrl: string;
  archiveUrl: string;
  zkAppAddress: string;
  oraclePublicKey: string;
  minOracleVersion: string;
  deployedAt: string;
}

export const DEPLOYMENT_CONFIG: DeploymentConfig = {
  network: "devnet",
  graphqlUrl: "https://mina-devnet-graphql.aurowallet.com/graphql",
  archiveUrl: "https://mina-devnet-archive.aurowallet.com/graphql",
  zkAppAddress: "B62qoPjGDju6GsVHboC4HeHjXpmP4wRSjsLn47cwchNSmnnVCVDSS2n",
  oraclePublicKey: "B62qqzcSYsiHuZ2NaExDKGvDrUPTQNoawG4JzuQMzWkXMh6SLFV1uWa",
  minOracleVersion: "1",
  deployedAt: "2026-12-18T21:22:56.739Z",
};
