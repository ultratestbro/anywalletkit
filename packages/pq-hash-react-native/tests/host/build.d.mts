/** The package directory. */
export declare const pkgDir: string
/** The C core. */
export declare const core: string
/** The C compiler: `$CC`, or clang. */
export declare const cc: string
export declare const STRICT: string[]
export declare const SANITIZE: string[]
/** Build the core and the harness into `out`; returns the path of the harness. */
export declare function buildHarness(out: string, name: string, flags: string[]): string
