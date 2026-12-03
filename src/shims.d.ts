/// <reference path="../node_modules/onnxruntime-web/types.d.ts" />

declare module '*.wasm' {
    const wasmBinary: Uint8Array;
    export default wasmBinary;
}
