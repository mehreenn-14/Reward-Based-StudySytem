import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Test files share one PostgreSQL test database (studyplatform_test)
    fileParallelism: false,
  },
});
