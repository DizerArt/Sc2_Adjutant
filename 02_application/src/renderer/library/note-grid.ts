// Notes contain strings only. Keep 00:45, leading zeroes, and '=' literal.
export type Grid = string[][];
export type Cell = { row: number; col: number };
export const gridLimits = { rows: 200, cols: 32, header: 120, cell: 500, total: 128_000 };
export function newGrid(rows = 6, cols = 4): Grid {
  return Array.from({length: rows}, () => Array<string>(cols).fill(""));
}

export function columnName(index: number) {
  let name = "";
  for (let i = index + 1; i > 0; i = Math.floor((i - 1) / 26)) {
    name = String.fromCharCode(65 + (i - 1) % 26) + name;
  }
  return name;
}

function validHeader(value: string) {
  return value.length <= gridLimits.header && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

export function validGrid(rows: Grid, headers?: string[]) {
  const size = rows[0]?.length ?? 0;
  if (headers && (headers.length !== size || !headers.every(validHeader))) return false;
  let length = 0;
  return rows.length > 0 && rows.length <= gridLimits.rows && size > 0 && size <= gridLimits.cols &&
    rows.every(row => row.length === size &&
      row.every(v => v.length <= gridLimits.cell && (length += v.length) <= gridLimits.total));
}

// Validate the whole paste before changing any cell. Expand within the sheet
// bounds, leaving values outside the pasted rectangle untouched.
export function pasteCells(grid: Grid, at: Cell, raw: string): Grid | undefined {
  if (raw.length > gridLimits.total + gridLimits.rows * (gridLimits.cols + 2)) return;
  const block = raw.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").map(row => row.split("\t"));
  if (at.row < 0 || at.col < 0 || at.row + block.length > gridLimits.rows) return;
  const width = Math.max(grid[0].length, at.col + Math.max(...block.map(row => row.length)));
  if (width > gridLimits.cols) return;
  const rows = newGrid(Math.max(grid.length, at.row + block.length), width);
  grid.forEach((row, i) => row.forEach((v, j) => { rows[i][j] = v; }));
  block.forEach((row, i) => row.forEach((v, j) => { rows[at.row+i][at.col+j] = v; }));
  if (validGrid(rows)) return rows;
}

// Pasting into the header uses the first clipboard row for names.
// Cell pastes always leave the existing names alone.
export function pasteFromHeader(grid: Grid, headers: string[] | undefined, col: number, raw: string) {
  if (raw.length > gridLimits.total + (gridLimits.rows + gridLimits.header + 1) * (gridLimits.cols + 2)) return;
  const [first, ...data] = raw.replace(/\r\n?/g, "\n").split("\n");
  const names = first.split("\t");
  if (col < 0 || col + names.length > gridLimits.cols || !names.every(validHeader)) return;
  const rows = data.length && !(data.length === 1 && data[0] === "") ?
    pasteCells(grid, { row: 0, col }, data.join("\n")) : grid;
  if (!rows) return;
  const width = Math.max(rows[0].length, col + names.length);
  return {
    rows: rows[0].length === width ? rows : rows.map(r => r.concat(Array<string>(width-r.length).fill(""))),
    headers: Array.from({length:width}, (_, i) => names[i-col] ?? headers?.[i] ?? ""),
  };
}

export function insertLine(grid: Grid, axis: keyof Cell, index: number) {
  if (axis === "row") return [...grid.slice(0,index), Array<string>(grid[0].length).fill(""), ...grid.slice(index)];
  return grid.map(row => [...row.slice(0,index), "", ...row.slice(index)]);
}

export function removeLine(grid: Grid, axis: keyof Cell, index: number) {
  if (axis === "row") return grid.filter((_,i) => i !== index);
  return grid.map(row => row.filter((_,i) => i !== index));
}