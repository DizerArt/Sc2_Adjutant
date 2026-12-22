const paths = {
  note: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6M9 16h6",
  table: "M3 4h18v16H3zM3 9h18M3 14h18M9 4v16M15 4v16",
  notes: "M5 4h15v16H5z M3 7h4M3 12h4M3 17h4M10 8h6M10 12h6M10 16h3",
  maps: "M3 5l6-2 6 3 6-2v15l-6 2-6-3-6 2zM9 3v15M15 6v15",
  pin: "M14 3l7 7-3 1-4 4 1 4-5-5-7 7 7-7-5-5 4 1 4-4z",
  strike: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M5.7 18.3 18.3 5.7",
  search: "M16 16l5 5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0",
  next: "M9 5l7 7-7 7",
  back: "M15 5l-7 7 7 7",
  add: "M12 5v14M5 12h14",
  player: "M17 7a5 5 0 1 1-10 0 5 5 0 1 1 10 0M3 21v-2a6 6 0 0 1 6-5h6a6 6 0 0 1 6 5v2z",
  build: "M3 5h18M3 12h18M3 19h18M6 3v4M15 10v4M10 17v4",
  remove: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  edit: "M4 16L16 4l4 4L8 20H4zM13 7l4 4",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 6v6l4 2",
  action: "M5 21V4h10l-1 3h6l-2 4 2 4h-8l1-3H5",
  minus: "M5 12h14",
  expand: "M5 2h14M5 22h14M12 5v14M8 9l4-4 4 4M8 15l4 4 4-4",
  contract: "M5 3h14M5 21h14M12 3v6M8 6l4 4 4-4M12 21v-6M8 18l4-4 4 4",
};

export function LibraryIcon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" className="library-icon" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8">
    <path d={paths[name]} />
  </svg>;
}
