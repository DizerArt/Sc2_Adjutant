export type BuildRace = "Terran" | "Protoss" | "Zerg";
export type BuildStep = {
  second: number;
  item: string;
  count: number;
  comment: string;
  /** In seconds. Missing on standard placements and pre-duration notes. */
  duration?: number;
  /** Start was reconstructed, completion was observed. */
  estimated?: boolean;
};
export type BuildNote = {
  kind: "build";
  title: string;
  text: string;
  race: BuildRace;
  steps: BuildStep[];
};
export type MapNote = { kind: "map"; title: string; text: string };
export type FreeNote = {
  kind: "note";
  title: string;
  text: string;
  table?: string[][];
  /** A blank heading uses its current column letter. Older notes omit this field. */
  headers?: string[];
};
export type NoteContent = BuildNote | MapNote | FreeNote;
export type BuildChoice = {
  pid: number;
  name: string;
  race: BuildRace;
  steps: BuildStep[];
  measured: number;
  estimated: number;
  tooLong: boolean;
};
export type NoteVersion = { id: string; revision: number };
export type NoteEntry = NoteVersion & { updatedAt: string; content: NoteContent };
export type MapMark = { id: string; pinned: boolean; struck: boolean };
export type NotebookBridge = {
  list(): Promise<NoteEntry[]>;
  matchBuilds(request: {matchId: string; replayPath: string}): Promise<BuildChoice[]>;
  save(content: NoteContent, previous?: NoteVersion): Promise<NoteEntry>;
  remove(version: NoteVersion): Promise<void>;
  marks(): Promise<MapMark[]>;
  mark(mark: MapMark): Promise<MapMark>;
};
