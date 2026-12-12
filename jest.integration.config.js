module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  modulePathIgnorePatterns: ['<rootDir>/.worktrees'],
  testMatch: ['**/test/integration/**/*.integration.test.ts'],
  setupFiles: ['dotenv/config'],
};
