import { defineConfig } from 'vitest/config'
// The post-quantum tests make leanSPHINCS keys in TypeScript, about 2.3 s each on the CI runner, and one test
// makes eight: the same 60 s as pq-hash.
export default defineConfig({ test: { include: ['test/**/*.test.ts'], testTimeout: 60_000 } })
