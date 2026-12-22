declare module "@diffusionstudio/piper-wasm/build/piper_phonemize.js" {
  export type Phonemizer = { callMain(args: string[]): void };
  export default function createPiperPhonemize(config: {
    wasmBinary: Uint8Array;
    getPreloadedPackage: () => ArrayBuffer;
    print: (line: string) => void;
    printErr: (line: string) => void;
  }): Promise<Phonemizer>;
}
