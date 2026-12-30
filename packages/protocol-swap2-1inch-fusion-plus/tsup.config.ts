import { defineConfig } from 'tsup'
export default defineConfig({ entry: {"index": "./src/index.ts", "order": "./src/order.ts", "escrow": "./src/escrow.ts", "provider": "./src/provider.ts", "protocol": "./src/protocol.ts", "server": "./src/server.ts"}, format: ['esm', 'cjs'], dts: true, sourcemap: true, clean: true, target: 'es2022', platform: 'neutral', external: [/^@anywalletkit\//, 'viem'] })
