// POS2 absolute records, with a separate signed-delta wire fixture in the tests.
export function positionStream(tag: number, rows: number[], duration: number, frames = duration + 1) {
  const view = new DataView(new ArrayBuffer(24 + rows.length / 2 * 9));
  [0x32534f50, duration, frames, 1, tag, rows.length/2].forEach((v,i) => view.setUint32(4*i,v,true));
  for (let i=0; i<rows.length; i+=2) {
    const start = 24 + i / 2 * 9;
    view.setUint32(start+1,rows[i],true);
    view.setUint32(start+5,rows[i+1],true);
  }
  return view.buffer;
}
