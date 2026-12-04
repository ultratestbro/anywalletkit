import { defineConfig } from 'vitest/config'
// The conformance suite against the compiled C core: needs a C compiler, so it is part of `pnpm test:host`, not of `pnpm test`.
export default defineConfig({ test: { include: ['tests/host/*.test.ts'], testTimeout: 120_000, hookTimeout: 120_000 } })
