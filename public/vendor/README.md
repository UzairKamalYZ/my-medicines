# Vendored scanner files

Served as-is, so the app needs no CDN (and works behind Cloudflare Access).

| File | From | Version |
|---|---|---|
| `barcode-detector.js` | npm `barcode-detector`, `dist/iife/ponyfill.js` (MIT, LICENSE-barcode-detector) | 3.2.5 |
| `zxing_reader.wasm` | npm `zxing-wasm`, `dist/reader/zxing_reader.wasm` (MIT; zxing-cpp is Apache-2.0, LICENSE-zxing-wasm) | 3.1.8 |

Update both together: `barcode-detector` checks that the `.wasm` matches the `zxing-wasm`
version it was built against.
