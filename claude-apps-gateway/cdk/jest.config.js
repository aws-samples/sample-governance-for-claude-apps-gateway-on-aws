// Jest config for the CDK stack tests. Uses ts-jest so tests are authored in
// TypeScript against the same construct types as the app, and the CDK
// `assertions` module (bundled in aws-cdk-lib) to assert on the synthesized
// CloudFormation template — no AWS account or credentials required.
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
  },
  // aws-cdk-lib writes each test app's synth output to a new $TMPDIR/cdk.out* folder and
  // deletes it only on a normal process exit, which Jest workers never reach; jest-autoclean deletes them after each
  // test file.
  setupFilesAfterEnv: ['aws-cdk-lib/testhelpers/jest-autoclean'],
};
