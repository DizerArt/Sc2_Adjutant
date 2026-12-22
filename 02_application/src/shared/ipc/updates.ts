export type ComposeUpdate =
  | { status: "offline" | "installing" }
  | { status: "current"; canInstall: boolean }
  | { status: "available"; version: string; bytes: number; canInstall: boolean };

export interface UpdateBridge {
  check(install: boolean): Promise<ComposeUpdate>;
  onProgress(listener: (percent: number) => void): () => void;
}
