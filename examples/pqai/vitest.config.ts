import { defineConfig } from 'vitest/config'

// leanSPHINCS in TypeScript: one key generation takes about a second, a signature about as long. The first test
// makes four keys, which is past the default 5 s on a CI runner. Same limit as packages/pq-hash.
export default defineConfig({ test: { testTimeout: 60_000 } })
