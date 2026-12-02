# Eve 1.0 packaging patch

The patch updates `dist/src/internal/node-esm-compat-banner.js` from the published
Eve 1.0.0 package (Apache-2.0). It requires a declaration terminator after a
candidate Node compatibility binding so prose in embedded skills does not
trigger parsing of the entire bundle. Real and escaped bindings still invoke
the parser.

If Rolldown reports its exact native AST conversion error, the plugin retries
with pinned Acorn 8.18.0. Syntax errors and other parser failures still stop
the build. The packaging tests execute the emitted ESM and verify both failure
paths.

The manifest pins the original and replacement bytes. `npm run security:patches`
verifies the packaging patch and the existing sprintf-js security patch.
