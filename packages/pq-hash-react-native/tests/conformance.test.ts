import { leanSphincsVerifyHash } from '@anywalletkit/pq-hash'
import { describeNativeLeanSphincsSigner } from './native-signer.js'
import { standInNative } from './support.js'

// The suite every PqSigner runs, and the checks of this package beside it, with
// @anywalletkit/pq-hash standing in for the native module: no C compiler needed, so this runs in
// `pnpm test`. It proves the TypeScript around the native call. The same file of checks runs on
// signatures the C core made in tests/host/conformance.test.ts (`pnpm test:host`).
describeNativeLeanSphincsSigner('nativeLeanSphincsSigner over a TypeScript stand-in', {
  module: () => standInNative(),
  verify: leanSphincsVerifyHash,
})
