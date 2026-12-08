// aws-cdk-lib writes each test app's synth output to a new $TMPDIR/cdk.out* folder and deletes it only on a normal
// process exit, which Jest workers never reach; jest-autoclean deletes them after each test file.
module.exports = { testEnvironment: 'node', roots: ['<rootDir>/test'], testMatch: ['**/*.test.ts'], transform: { '^.+\\.tsx?$': 'ts-jest' }, setupFilesAfterEnv: ['aws-cdk-lib/testhelpers/jest-autoclean'] };
