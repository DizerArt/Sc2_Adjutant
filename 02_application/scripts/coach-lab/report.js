"use strict";
// This file and all chunks live next to the user's database. Loading a match
// never fetches a network resource. Text from replays remains plain text.
const $ = id => document.getElementById(id);
const db = JSON.parse($("catalog").textContent);
const byId = new Map(db.sides.map(r => [r.i, r]));
const PAGE = 30;
const fmt = n => n == null ? "—" : n.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
const time = s => s == null ? "—" : Math.floor(Math.round(s) / 60) + ":" + String(Math.round(s) % 60).padStart(2, "0");
const tick = n => n == null ? "—" : time(n / 22.4);
const day = d => d.split("-").reverse().join(".");
const title = { unit: "Юниты", building: "Здания", upgrade: "Апгрейды", attachment: "Перестановки" };
const type = {0:"Трекер",1:"Реконструкция",2:"Только готовность"};
const chunks = new Map();
let active, mode = "replay", tab = "build", kind = "all", horizon = 360, filtered = [], page = 0;
let version = 0;

function node(tag, value = "", css = "") {
  const x = document.createElement(tag);
  if (css) x.className = css;
  if (value !== "") x.textContent = value;
  return x;
}
function add(parent, ...children) {
  parent.append(...children);
  return parent;
}
function pressed(x, value) { x.setAttribute("aria-pressed", String(value)); }
function button(text, action, selected) {
  const btn = node("button", text);
  btn.type = "button";
  if (selected !== undefined) pressed(btn, selected);
  btn.onclick = action;
  return btn;
}
function choices(el, options, prompt) {
  el.replaceChildren(new Option(prompt, ""), ...options.map(x => new Option(x,x)));
}
function source(text, url) {
  if (!/^https:\/\//.test(url)) return node("span", text);
  const a = node("a", text);
  a.href = url;
  a.rel = "noreferrer noopener";
  a.target = "_blank";
  return a;
}
function table(container, headers, cells, css = "") {
  const grid = node("table", "", css);
  const head = grid.createTHead().insertRow();
  for (const name of headers) add(head, node("th",name));
  const body = grid.createTBody();
  for (const items of cells) {
    const row = body.insertRow();
    for (const v of items) add(row.insertCell(), v instanceof Node ? v : String(v ?? "—"));
  }
  if (cells.length) add(container, add(node("div","","scroll"),grid));
  else add(container, node("p","Нет данных для выбранного отрезка.","note"));
}
function thing(k, name, status = 0) {
  const n = node("span", name, "thing " + k);
  if (status) add(n,node("small",status === 1 ? "прервано" : "не завершено"));
  return n;
}
function controls(box, options, selected, call, label) {
  const bar = node("div","","tools");
  if (label) add(bar,node("span",label,"label"));
  for (const [k,v] of options) add(bar,button(v,()=>call(k),selected===k));
  add(box,bar);
}
function legend(el, all = true) {
  const x = node("div","","legend");
  for (const [k,v] of Object.entries(title)) if (all || k !== "attachment") add(x,node("span",v,k));
  add(el,x);
}

// The JSON inside each chunk is gzip-compressed so the catalogue is fast
// to open and only a small group of games is read when a row is selected.
window.loadLocal = async (key, encoded) => {
  const entry = chunks.get(key);
  if (!entry) return;
  try {
    const raw = Uint8Array.from(atob(encoded), c=>c.charCodeAt(0));
    const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"));
    entry.resolve(await new Response(stream).json());
  } catch(e) { entry.reject(e); }
};
function load(key) {
  if (chunks.has(key)) return chunks.get(key).promise;
  if (chunks.size >= 4) {
    for (const [id,entry] of chunks) if (entry.done) { chunks.delete(id); break; }
  }
  const task = {};
  task.promise = new Promise((ok,bad) => { task.resolve=ok; task.reject=bad; });
  chunks.set(key,task);
  const script = document.createElement("script");
  script.src = "viewer-data/" + key + ".js";
  script.onerror = () => { task.reject(Error("Missing data")); chunks.delete(key); };
  script.onload = () => script.remove();
  task.promise.then(()=>task.done=true,()=>task.done=true);
  document.head.append(script);
  return task.promise;
}

function sourceMode(next) {
  mode = next;
  const guide = mode==="guide";
  pressed($("mode-replay"),!guide);
  pressed($("mode-guide"),guide);
  $("evidence").hidden = $("favorites").hidden = guide;
  $("find").placeholder = guide ? "Название или стиль" : "Игрок, карта, турнир";
  $("patch").setAttribute("aria-label",guide ? "Группа патчей на сайте" : "Версия игры");
  choices($("patch"),guide ? [...new Set(db.guides.map(x=>x.p))].sort((a,b)=>b.localeCompare(a,undefined,{numeric:true})) : db.patches,
    guide ? "Все группы" : "Все патчи");
  choices($("mu"),[...new Set((guide ? db.guides : db.sides).map(x=>x.m))].sort(),"Все матчапы");
  reset();
}
function reset(){
  $("find").value = $("mu").value = $("patch").value = "";
  $("proof").checked = false;
  update();
}
function update(){
  const q = $("find").value.toLowerCase().trim();
  const mu = $("mu").value, patch = $("patch").value, verified=$("proof").checked;
  const source = mode === "guide" ? db.guides : db.sides;
  filtered = source.filter(r=> (!mu || mu===r.m) && (!patch || r.p===patch)
    && (!verified || r.e) && (!q || (mode==="replay" && stars.some(name=>name.toLowerCase()===q) ? r.n.toLowerCase()===q : r.search.includes(q))));
  for (const el of $("favorites").children) pressed(el,q===el.textContent.toLowerCase());
  $("results").textContent = (mode==="guide" ? "Планов " : "Билдов игроков ")+fmt(filtered.length);
  page=0;
  pick(filtered[0]);
}
function list(){
  const scroll = $("entries").scrollTop;
  const selected = filtered.slice(page*PAGE,(page+1)*PAGE);
  $("entries").replaceChildren(...selected.map(r=>{
    const row = button("",()=>pick(r),r===active);
    row.className = "row";
    const line = add(node("span"),node("i",r.m),r.n);
    const subtitle = mode==="guide" ? day(r.d)+" · "+fmt(r.steps)+" шагов" : r.map+" · "+time(r.sec);
    if (mode==="replay") add(line,"  /  ",node("small",r.o));
    row.title = line.textContent+" · "+subtitle;
    add(row,line,node("span",subtitle));
    return row;
  }));
  $("before").disabled = page===0;
  $("after").disabled = (page+1)*PAGE>=filtered.length;
  $("number").textContent = filtered.length ? (page+1)+" / "+Math.ceil(filtered.length/PAGE) : "—";
  $("entries").scrollTop = scroll;
  const chosen=$("entries").querySelector('[aria-pressed=true]');
  if(chosen) chosen.scrollIntoView({block:"nearest"});
}
function pick(item){
  active=item;
  list();
  render();
}
function navigate(id){
  const rival = byId.get(id);
  if (!rival) return;
  $("mu").value = $("find").value = "";
  $("proof").checked = false;
  const patch = $("patch").value;
  filtered=db.sides.filter(r=>!patch || r.p===patch);
  $("results").textContent="Билдов игроков "+fmt(filtered.length);
  for (const el of $("favorites").children) pressed(el,false);
  page=Math.floor(filtered.indexOf(rival)/PAGE);
  pick(rival);
  $("entries").querySelector('[aria-pressed=true]')?.scrollIntoView({block:"nearest"});
}

function build(el,main,opp){
  const area = node("div");
  function paint() {
    area.replaceChildren();
    controls(area,[[360,"6 мин"],[600,"10 мин"],[0,"Вся игра"]],horizon,value=>{horizon=value;paint();},"Период");
    controls(area,[["all","Всё"],...Object.entries(title)],kind,value=>{kind=value;paint();},"События");
    const steps=[];
    for (const [i,side] of [main,opp].entries()) for(const [item,a,b,t,s] of side.steps){
      const [key,name]=db.items[item];
      const at=a??b;
      if ((horizon && at>horizon*22.4) || (kind!=="all" && key!==kind)) continue;
      steps.push({at,key,name,a,b,t,s,i});
    }
    steps.sort((a,b)=>a.at-b.at || a.i-b.i);
    const entries=[];
    // Only group truly simultaneous orders with identical timing and status.
    for(const s of steps) {
      const prev=entries.at(-1);
      if (prev && prev.i===s.i && prev.name===s.name && prev.a===s.a && prev.b===s.b && prev.s===s.s && prev.t===s.t) prev.n++;
      else entries.push({...s,n:1});
    }
    add(area,node("p","≈ указывает на восстановленное время заказа. Прочерк означает, что известен только момент готовности. Для прерванной стройки в конце указан момент потери объекта.","note"));
    table(area,["Начало","Конец",active.n,active.o,"Источник времени"],entries.map(s=>{
      const unit=s.name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/Level(\d+)$/, "Level $1");
      const name=thing(s.key,unit+(s.n>1 ? " ×"+s.n : ""),s.s);
      const start=node("span",(s.t===1 ? "≈ " : "")+tick(s.a));
      start.className=s.i?"their":"our";
      return [start,tick(s.b),s.i?"":name,s.i?name:"",type[s.t]];
    }), "orders");
    legend(area);
  }
  add(el,area);paint();
}

function values(one,two){
  return add(node("div","","multi"),node("span",fmt(one),"our"),node("span",fmt(two),"their"));
}

function checkpoints(el,main,opp) {
  const others=new Map(opp.points.map(row=>[row[0],row]));
  add(el,add(node("div","","legend"),node("strong",active.n,"our"),node("strong",active.o,"their")));
  const rows=main.points.map(row=>{
    const same=others.get(row[0]) || [];
    const tickInfo=node("span",time(row[0]));
    tickInfo.title="Последний замер SC2 к этой минуте "+tick(row[8]);
    return [tickInfo,...[1,2,7,3,4,5,6].map(i=>values(row[i],same[i]))];
  });
  table(el,["Время","Рабочие","Лимит","Потолок","Армия","Доход / мин","В запасе M","В запасе G"],rows);
  add(el,node("p","Показан последний замер не старше 12 секунд к каждой полной минуте до 20-й включительно. Армия и доход указаны в минералах и газе вместе. Запас разделён на минералы и газ. Потолок ограничен 200, фактическое потребление не обрезается.","note"));
}

function cohort(el,main) {
  const reference=db.bench[active.p+"/"+active.m] || [];
  const observed=new Map(main.points.map(r=>[r[0],r]));
  add(el,node("h3",active.m+" · "+active.p+" · "+active.n));
  if(!reference.length) {
    add(el,node("p","Недостаточно данных с этим патчем и матчапом. Для сравнения нужны не менее пяти разных игроков и двадцати наблюдений к одной минуте. Замеры с других патчей не подставляются.","empty"));
    return;
  }
  add(el,node("p","Голубым выделен выбранный игрок. Ниже — медиана и центральные 50% турнирной выборки. Для каждого ника сначала берётся его собственная медиана, чтобы игроки с большим числом игр не определяли весь результат.","note"));
  table(el,["Время","Рабочие","Лимит","Армия","Доход / мин","Наблюдений","Ников"],reference.map(row=>{
    const sample=observed.get(row[0]);
    return [time(row[0]),...row.slice(3).map(([lo,mid,hi],i)=>{
      const x=node("span",fmt(sample?.[i+1]),"our");
      return add(x,node("small",fmt(mid)+"  ("+fmt(lo)+"–"+fmt(hi)+")"));
    }),fmt(row[1]),fmt(row[2])];
  }));
  add(el,node("p","Это ориентир для сравнения решений, а не норматив лиги. Сюда входят только игроки, чей ник также встретился в имени или пути файла. План, давление и ранние потери меняют темп развития. До поздних отметок доходят только длинные игры.","note"));
}

function gameView(el,r,chunk){
  const match=chunk.maps[r.g], main=chunk.sides[r.i], other=chunk.sides[r.rival];
  add(el,add(node("div","","headline"),node("strong",r.m),[r.map,time(r.sec),r.p,day(r.d)].join("  ·  ")));
  add(el,add(node("h2"),node("span",r.n,"our"),node("span","vs","vs"),node("span",r.o,"their")));
  add(el,node("p",db.events[r.a][0],"label"));
  const summary=add(node("div","","summary"),
    node("span",r.w?"Победа":"Поражение",r.w?"win":"loss"),
    node("span",fmt(main.apm)+" APM"),
    node("span",r.e?"Ник в файле и реплее":"Ник из реплея"));
  add(summary,button("Сменить игрока",()=>navigate(r.rival)));
  if(/^[0-9a-f]{64}$/.test(match.sha)){
    const dl=node("a","Файл реплея ↗");
    dl.href="replays/"+match.sha+".SC2Replay";
    dl.download=match.sha+".SC2Replay";
    add(summary,dl);
  }
  add(el,summary);
  const tabs=node("nav","","tabs"), body=node("section");
  add(el,tabs,body);
  const panes={build:["Билд-ордер",build],eco:["Динамика игры",checkpoints],peers:["Ориентиры",cohort]};
  function change(key) {
    tab=key;
    for(const b of tabs.children) pressed(b,b.dataset.tab===key);
    body.replaceChildren();
    panes[key][1](body,main,other);
  }
  for(const [k,[name]] of Object.entries(panes)){
    const b=button(name,()=>change(k));
    b.dataset.tab=k;
    add(tabs,b);
  }
  change(tab);
  const refs=add(node("details","","refs"),node("summary","Источники и проверка игры"));
  add(refs,node("p","У обеих сторон по 12 рабочих в начале партии. Связь между ником и файлом служит дополнительным подтверждением, но не гарантирует личность игрока. Рейтинг из турнирного реплея не используется для оценки лиги."));
  for(const [event,name] of match.sources) {
    add(refs,add(node("p"),source(db.events[event][0]+" ↗",db.events[event][1]), " · ",name));
  }
  add(refs,node("p","SHA-256 · "+match.sha));
  add(el,refs);
}

function guideView(el,r,entry){
  add(el,add(node("div","","headline"),node("strong",r.m),"Группа "+r.p+"  ·  "+day(r.d)));
  add(el,node("h2",r.n));
  add(el,add(node("div","","summary"),node("span",r.style||"План"),node("span",fmt(entry.steps.length)+" шагов")));
  add(el,node("p","Авторский план без подтверждения реплеем. Старт и совместимость с конкретным патчем требуют проверки. В ориентиры и расчёт MMR такие планы не входят. Прочерк означает, что автор не указал время или лимит.","note"));
  const links=node("div","","legend");
  for (const [url,pub] of entry.sources) add(links,source("Spawning Tool · "+day(pub)+" ↗",url));
  add(el,links);
  table(el,["Время","Лимит","Что заказать","Кол-во"],entry.steps.map(([s,food,k,name,n])=>[time(s),fmt(food),thing(k,name),fmt(n)]));
  legend(el,false);
}

async function render(){
  const stamp=++version, r=active, el=$("detail");
  el.replaceChildren();
  el.scrollTop=0;
  if(!r){
    add(el,node("p","Ничего не найдено. Измените запрос или сбросьте фильтры.","empty"));
    return;
  }
  add(el,node("p","Открываю локальные данные…","note"));
  try{
    const guide=mode==="guide";
    const chunk=await load(guide ? "plans" : "matches"+Math.floor((r.g-1)/db.batch));
    if(stamp!==version) return;
    el.replaceChildren();
    if(guide) guideView(el,r,chunk[r.i]); else gameView(el,r,chunk);
  }catch{
    if(stamp!==version) return;
    el.replaceChildren(node("p","Не удалось прочитать данные. Откройте страницу в актуальном Edge или Chrome рядом с папкой viewer-data.","empty"));
  }
}

for(const r of db.sides) r.search=[r.n,r.map,db.events[r.a][0]].join(" ").toLowerCase();
for(const r of db.guides) r.search=[r.n,r.style].join(" ").toLowerCase();
for(const [n,k] of [[db.counts.game,"игр"],[db.counts.guide,"гайдов"],[db.counts.archive,"источников реплеев"]]){
  add($("counts"),add(node("span"),node("b",fmt(n)),k));
}
$("date").textContent="Собрано "+day(db.meta.created_utc.slice(0,10))+" · Патч 5.0.16 исключён";
const stars=["Maru","Serral","Reynor","Clem","sOs","Stats"];
for(const name of stars){
  const btn=button(name,()=>{ $("find").value=$("find").value===name?"":name;update(); });
  add($("favorites"),btn);
}
$("find").oninput=$("patch").onchange=$("mu").onchange=$("proof").onchange=update;
$("mode-replay").onclick=()=>sourceMode("replay");
$("mode-guide").onclick=()=>sourceMode("guide");
$("before").onclick=()=>{page--;pick(filtered[page*PAGE]);};
$("after").onclick=()=>{page++;pick(filtered[page*PAGE]);};
$("reset").onclick=reset;
sourceMode("replay");
