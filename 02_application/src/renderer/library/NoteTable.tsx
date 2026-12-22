import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import { useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { LibraryIcon } from "./LibraryIcon.js";
import {
  type Cell, type Grid, columnName, gridLimits, insertLine, pasteCells, pasteFromHeader, removeLine, validGrid,
} from "./note-grid.js";

type Props = {
  rows: Grid; headers?: string[]; locale: AppLanguage;
  change?: (grid?: Grid, headers?: string[]) => void;
};

export function NoteTable({ rows, headers, locale, change }: Props) {
  const [active, setActive] = useState<Cell>({ row: 0, col: 0 });
  const [pending, setPending] = useState<keyof Cell | "table">();
  const [error, setError] = useState(false);
  const area = useRef<HTMLDivElement>(null);
  const originalName = useRef("");
  const focusAfterResize = useRef<Cell | null>(null);
  const height = rows.length;
  const width = rows[0].length;
  const address = columnName(active.col) + (active.row+1);
  const selectedName = headers?.[active.col]?.trim();
  const limit = uiText(locale, "upTo200Rows32Columns120Characters");

  function select(cell: Cell) {
    setActive(cell);
    setPending(undefined);
    setError(false);
  }
  function focus(row: number, col: number) {
    if (row < 0 || col < 0 || row >= gridLimits.rows || col >= gridLimits.cols) return;
    const sheet = area.current;
    const field = sheet?.querySelector<HTMLInputElement>('input[data-cell="' + row + '-' + col + '"]');
    const corner = sheet?.querySelector("thead th");
    if (!sheet || !field || !corner) return;
    // Default focus scrolling can leave the cell behind the sticky headers.
    field.focus({ preventScroll: true });
    field.select();
    const bounds = sheet.getBoundingClientRect();
    const start = corner.getBoundingClientRect();
    const cell = field.getBoundingClientRect();
    sheet.scrollLeft += Math.min(0, cell.left - start.right) ||
      Math.max(0, cell.right - bounds.left - sheet.clientWidth);
    sheet.scrollTop += Math.min(0, cell.top - start.bottom) ||
      Math.max(0, cell.bottom - bounds.top - sheet.clientHeight);
    const editor = sheet.closest(".note-editor");
    const heading = editor?.querySelector("header");
    const tools = sheet.parentElement?.querySelector(".note-table-tools");
    if (editor && heading && tools) {
      const first = tools.getBoundingClientRect().top - heading.getBoundingClientRect().bottom - 4;
      const last = field.getBoundingClientRect().bottom - editor.getBoundingClientRect().bottom + 6;
      // Prefer to keep both the tools and the active row visible.
      editor.scrollTop += Math.max(last, Math.min(0, first));
    }
  }
  // Focus the new cell as soon as the changed rows or columns are mounted.
  // A later animation frame could steal focus back from a different heading.
  useLayoutEffect(() => {
    const target = focusAfterResize.current;
    focusAfterResize.current = null;
    if (target) focus(target.row, target.col);
  }, [height, width]);
  function update(next: Grid, names = headers) {
    // The grid can grow during a paste as well as through the column button.
    const nextHeaders = names?.some(Boolean) ? next[0].map((_, i) => names[i] ?? "") : undefined;
    if (!validGrid(next, nextHeaders)) { setError(true); return; }
    change?.(next, nextHeaders);
    setError(false);
    setPending(undefined);
  }
  function rename(col: number, name: string) {
    update(rows, rows[0].map((_, i) => i === col ? name : headers?.[i] ?? ""));
  }
  function pasteHeader(event: ClipboardEvent<HTMLInputElement>, col: number) {
    const text = event.clipboardData.getData("text/plain");
    if (!/[\t\n\r]/.test(text) && text.length <= gridLimits.header) return;
    event.preventDefault();
    const next = pasteFromHeader(rows, headers, col, text);
    if (!next) { setError(true); return; }
    update(next.rows, next.headers);
  }
  function add(axis: keyof Cell) {
    const index = axis === "row" ? height : width;
    if (index >= (axis === "row" ? gridLimits.rows : gridLimits.cols)) return;
    focusAfterResize.current = { ...active, [axis]:index };
    update(insertLine(rows, axis, index));
  }
  function remove(axis: keyof Cell | "table", confirmed = false) {
    const filled = axis === "table" ? headers?.some(Boolean) || rows.some(line => line.some(Boolean)) :
      axis === "row" ? rows[active.row].some(Boolean) : headers?.[active.col] || rows.some(line => line[active.col]);
    if (filled && !confirmed) { setPending(axis); return; }
    if (axis === "table") { change?.(); return; }
    const next = removeLine(rows, axis, active[axis]);
    if (!next.length || !next[0].length) return;
    focusAfterResize.current = {
      row: Math.min(active.row, next.length-1), col: Math.min(active.col, next[0].length-1),
    };
    update(next, axis === "col" ? headers?.filter((_, i) => i !== active.col) : headers);
  }
  function paste(event: ClipboardEvent<HTMLInputElement>, at: Cell) {
    const text = event.clipboardData.getData("text/plain");
    if (!/[\t\n\r]/.test(text) && text.length <= gridLimits.cell) return;
    event.preventDefault();
    const next = pasteCells(rows, at, text);
    if (!next) { setError(true); return; }
    update(next);
  }
  function key(event: KeyboardEvent<HTMLInputElement>, row: number, col: number) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const field = event.currentTarget;
    let y = row, x = col;
    switch (event.key) {
      case "Enter": y += event.shiftKey ? -1 : 1; break;
      case "ArrowUp":
        if (row === 0) {
          event.preventDefault();
          area.current?.querySelector<HTMLInputElement>('input[data-header="' + col + '"]')?.focus();
          return;
        }
        y--; break;
      case "ArrowDown": y++; break;
      case "ArrowLeft": if (field.selectionStart || field.selectionEnd) return; x--; break;
      case "ArrowRight": if (field.selectionStart !== field.value.length) return; x++; break;
      case "Tab":
        x += event.shiftKey ? -1 : 1;
        if (x >= width) { x = 0; y++; }
        if (x < 0) { x = width-1; y--; }
        break;
      default: return;
    }
    // Tab can leave the grid in both directions. Enter can add a row.
    if (y === height && event.key === "Enter" && height < gridLimits.rows) {
      event.preventDefault();
      add("row");
      return;
    }
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    event.preventDefault();
    focus(y, x);
  }

  return <section className="note-table">
    {change && <div className="note-table-tools">
      <strong><LibraryIcon name="table" />{address}</strong>
      <button type="button" className="lib-button add-row" disabled={height >= gridLimits.rows}
        onClick={() => add("row")}><LibraryIcon name="add" />{uiText(locale, "row")}</button>
      <button type="button" className="lib-button add-col" disabled={width >= gridLimits.cols}
        onClick={() => add("col")}><LibraryIcon name="add" />{uiText(locale, "column")}</button>
      <div className="sheet-delete">
        {(["row","col","table"] as const).map(axis => {
          const label = axis === "row" ? (uiText(locale, "rowLabel")) + (active.row+1) :
            axis === "col" ? (uiText(locale, "columnLabel")) + columnName(active.col) : (uiText(locale, "table"));
          const title = (uiText(locale, "delete")) + label +
            (axis === "col" && selectedName ? " · " + selectedName : "");
          return <button type="button" className="lib-button lib-danger" key={axis} data-remove={axis}
            disabled={axis === "row" && height <= 1 || axis === "col" && width <= 1}
            aria-label={title} title={title} onClick={() => remove(axis)}>
            <LibraryIcon name="remove" />{label}</button>;
        })}
      </div>
    </div>}
    {pending && <div role="alert" className="sheet-confirm">
      {pending === "table" ? (uiText(locale, "deleteTheEntireTableAndItsData")) :
        pending === "row" ? (uiText(locale, "deleteThePopulatedRow")) :
          selectedName ? (locale === "de" ? "Spalte „" + selectedName + "“ löschen?" : locale === "ru" ? "Удалить столбец «" + selectedName + "»?" : "Delete the column “" + selectedName + "”?") :
            (uiText(locale, "deleteThePopulatedColumn"))}
      <button type="button" className="lib-button" onClick={() => setPending(undefined)}>{uiText(locale, "cancel")}</button>
      <button type="button" className="lib-button lib-danger" onClick={() => remove(pending, true)}>{uiText(locale, "deleteLabel")}</button>
    </div>}
    <div className="sheet-scroll" ref={area}>
      <table aria-label={uiText(locale, "noteTable")}>
        <thead><tr><th aria-hidden="true" />
          {rows[0].map((_, col) => {
            const letter = columnName(col);
            const name = headers?.[col] ?? "";
            const label = (uiText(locale, "columnName")) + letter;
            return <th scope="col" key={col} data-active={!!change && active.col === col}>
              {change ? <label className="sheet-heading" title={name || (uiText(locale, "clickToRename"))}>
                <input type="text" size={1} autoComplete="off" maxLength={gridLimits.header}
                  data-header={col} value={name} placeholder={letter} aria-label={label}
                  onFocus={event => {
                    originalName.current = name;
                    select({row:active.row, col});
                    event.currentTarget.select();
                  }}
                  onChange={event => rename(col, event.target.value)}
                  onPaste={event => pasteHeader(event,col)}
                  onKeyDown={event => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Escape") {
                      event.preventDefault();
                      rename(col, originalName.current);
                      event.currentTarget.blur();
                    } else if (event.key === "Enter" || event.key === "ArrowDown") {
                      event.preventDefault();
                      focus(0, col);
                    }
                  }} />
                <LibraryIcon name="edit" />
              </label> : name || letter}
            </th>;
          })}
        </tr></thead>
        <tbody>
          {rows.map((line, row) => <tr key={row}>
            <th scope="row" data-active={!!change && active.row === row}>{row+1}</th>
            {line.map((value, col) => <td key={col}>
              {change ? <input type="text" spellCheck={false} autoComplete="off"
                aria-label={[columnName(col)+(row+1), headers?.[col]].filter(Boolean).join(" · ")}
                data-cell={row+"-"+col} maxLength={gridLimits.cell}
                value={value} onFocus={() => select({ row, col })} onChange={event => {
                  const next = [...rows];
                  next[row] = [...line];
                  next[row][col] = event.target.value;
                  update(next);
                }} onKeyDown={event => key(event,row,col)} onPaste={event => paste(event,{row,col})} /> :
                <span>{value}</span>}
            </td>)}
          </tr>)}
        </tbody>
      </table>
    </div>
    {change && <small className={error ? "lib-error" : "lib-muted"} role="status" title={limit}>
      {error ? (uiText(locale, "dataDoesNotFit")) + limit :
        uiText(locale, "clickAHeadingToRenameItTabMoves")}
    </small>}
  </section>;
}