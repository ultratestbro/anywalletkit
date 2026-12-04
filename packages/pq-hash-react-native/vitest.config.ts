import { defineConfig } from 'vitest/config'
// tests/host needs a C compiler and has a configuration of its own (vitest.host.config.ts): `pnpm test:host`.
export default defineConfig({ test: { include: ['tests/*.test.ts'], testTimeout: 60_000 } })
