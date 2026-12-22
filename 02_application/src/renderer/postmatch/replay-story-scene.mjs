import { containRect } from './replay-story.mjs';

export function terrainCaption(background, english=false) {
  if(background?.source_kind==='minimap')return english?'Minimap terrain':'Подложка миникарты';
  const approximate=background?.registration?.accuracy!=='validated';
  return english?(approximate?'Map Editor export · approximate alignment':'Map Editor export'):(approximate?'Экспорт Map Editor · приблизительная привязка':'Экспорт Map Editor');
}

/** Same letterboxed rectangle for the image and world-coordinate markers. */
export function terrainGeometry(background, width, height) {
  const fit=containRect(width,height,...(background?.image_size||[]));
  return fit?{fit,bounds:background.bounds,padding:0,strict:true}:null;
}
