// The event storming result as the wall of sticky notes people make of it: one self-contained page, drawn from the same state as the document.
// Colours and places follow the notation of the DDD Crew (https://github.com/ddd-crew/eventstorming-glossary-cheat-sheet): time runs to the
// right, information and command with the actor stuck on it, then the event; a policy leads to the next command; rules are pale yellow strips
// (https://github.com/ddd-by-examples/library/blob/master/docs/design-level.md); open points are pink and turned a little.
import { BACK, STOP, openGaps, placesOf, toldFlows } from './event-storming.mjs';

export const EVENT_STORMING_BOARD = 'event-storming-board.html';
const FRAME = 40; // height of the name above a part that is run; keeps notes of nested parts on one line
const list = (value) => (Array.isArray(value) ? value : []);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (sign) => `&#${sign.charCodeAt(0)};`);
const LEGEND = [['event', '이벤트', '일어난 일'], ['command', '커맨드', '하려는 일'], ['actor', '액터', '커맨드를 내리는 쪽'], ['policy', '정책', '이벤트가 나면 늘 이어지는 일'], ['info', '볼 정보', '결정할 때 보는 것'], ['rule', '규칙', '눌러서 원문 보기'], ['hot', '핫스팟', '아직 정할 것']];

const strips = (rules) => {
  const by = new Map();
  for (const item of list(rules)) by.set(item.rule, [...(by.get(item.rule) ?? []), item]);
  return by.size ? `<div class="rules">${[...by].map(([rule, own]) => `<button class="rule" data-rule="${esc(rule)}" data-lines="${esc(own.map((item) => item.line).join('\n'))}"><b>${esc(rule)}</b> ${esc(own[0].title)}</button>`).join('')}</div>` : '';
};
const ends = (text, stop) => `<span class="end${stop ? ' stop' : ''}">${esc(text)}</span>`;

// Pieces of a line of notes. `up`: how many names of parts stand above its notes.
const line = (pieces) => { const up = Math.max(0, ...pieces.map((piece) => piece.up)); return { up, html: `<div class="line" style="--b:${up * FRAME + 52}px">${pieces.map((piece) => `<div class="piece${piece.bare ? ' bare' : ''}" style="padding-top:${(up - piece.up) * FRAME}px">${piece.html}</div>`).join('')}</div>` }; };
const note = (html, bare) => ({ up: 0, html, bare });

function drawFlow(flow, linkTo) {
  const { named, uses, apart, inside } = placesOf(flow), local = (path) => `${flow.name}/${path.name}`;
  // A flow of an activity that is not drawn yet has no place to go to.
  const away = (name, back) => { const id = linkTo(named.has(name) ? local(named.get(name)) : name), tag = id ? 'a' : 'div'; return note(`<${tag} class="note away"${id ? ` href="#${esc(id)}"` : ''}><small>${back ? '거친 뒤 돌아옴' : '이어지는 곳'}</small>${esc(name)}</${tag}>`); };
  const event = (item, several) => `<div class="block"><div class="note event">${esc(item.event)}${item.when && several ? `<small>${esc(item.when)}</small>` : ''}</div>${strips(item.rules)}</div>`;
  const draw = (path, end, trail) => {
    const from = (at) => {
      const pieces = [];
      for (let index = at; index < path.steps.length; index += 1) {
        const step = path.steps[index], last = index === path.steps.length - 1;
        if (step.policy) pieces.push(note(`<div class="block wide"><div class="note policy">${esc(step.policy)}</div>${strips(step.rules)}</div>`));
        else if (step.hotspot) pieces.push(note(`<div class="note hot">${esc(step.hotspot)}</div>`));
        else if (step.run) {
          if (inside(step.run) && !trail.includes(step.run)) {
            const inner = named.get(step.run), drawn = draw(inner, '이 부분 끝', [...trail, inner.name]);
            pieces.push({ up: drawn.up + 1, html: `<section class="part"><h4>${esc(inner.name)}${inner.each ? `<small>반복: ${esc(inner.each)}</small>` : ''}</h4>${drawn.html}${strips(step.rules)}</section>` });
          } else { const piece = away(step.run, true); pieces.push(note(`<div class="block">${piece.html}${strips(step.rules)}</div>`)); }
        } else {
          const info = list(step.information);
          pieces.push(note(`<div class="block act"><div class="pair">${info.length ? `<div class="note info">${info.map((item) => `<span>${esc(item)}</span>`).join('')}</div>` : ''}<div class="note command">${esc(step.command)}<span class="actor">${esc(step.actor)}</span></div></div>${strips(step.rules)}</div>`));
          const several = step.events.length > 1, on = step.events.filter((item) => !item.next && !last), off = step.events.filter((item) => !on.includes(item));
          if (!several && on.length) { pieces.push(note(event(on[0], false))); continue; }
          if (!several && !step.events[0].next) { pieces.push(note(event(step.events[0], false))); continue; }
          // Those that go on together stand on top, the rest of the line behind them; every other one has its own line below.
          // Where the others only end or lead away, they stand right below and the line goes on beside them, however long it gets.
          const short = on.length && !last && !off.some((item) => inside(item.next) && !trail.includes(item.next)), rows = [];
          if (on.length) rows.push(line([note(on.length > 1 ? `<div class="together">${on.map((item) => event(item, several)).join('')}</div>` : event(on[0], several), true), ...(last || short ? [] : [from(index + 1)])]));
          for (const item of off) {
            const name = item.next, goes = !name ? note(ends(end)) : name === STOP ? note(ends('모두 중단', true)) : name === BACK || name === '끝' ? note(ends(end)) : inside(name) && !trail.includes(name) ? draw(named.get(name), end, [...trail, name]) : away(name);
            rows.push(line([note(event(item, several), true), goes]));
          }
          if (short && !off.length) { pieces.push(rows[0]); continue; }
          pieces.push(rows.length > 1 ? { up: rows[0].up, bare: true, html: `<div class="branch${short ? ' short' : ''}">${rows.map((row) => `<div class="row" style="--b:${row.up * FRAME + 52}px">${row.html}</div>`).join('')}</div>` } : rows[0]);
          if (!short) return line(pieces);
        }
      }
      return line(pieces);
    };
    return from(0);
  };
  const start = note(`<div class="note start"><small>시작</small>${esc(flow.starts)}<small class="then">끝</small>${esc(flow.ends)}</div>`), main = draw(flow.paths[0], '끝', [flow.name]);
  return `<div class="wall">${line([start, main]).html}</div>${apart.map((path) => `<section class="aside" id="${esc(linkTo(local(path)))}"><h4>${esc(path.name)}${path.each ? `<small>반복: ${esc(path.each)}</small>` : ''}${path.opens ? `<small>시작: ${esc(path.opens)}</small>` : ''}</h4>${draw(path, uses.get(path.name) ? '이 부분 끝' : '끝', [path.name]).html}</section>`).join('')}`;
}

export function stormBoard(storm, parts, { requirements = 'requirements.md' } = {}) {
  const told = toldFlows(storm, parts), ids = new Map();
  const put = (key) => ids.set(key, `f${ids.size + 1}`);
  for (const { part, flows } of told) for (const flow of flows) { put(`${part.id}: ${flow.name}`); for (const path of flow.paths) put(`${part.id}: ${flow.name}/${path.name}`); }
  const used = new Set(), texts = {};
  const lanes = told.map(({ part, flows, loose }) => {
    const linkTo = (name) => ids.get(name) ?? ids.get(`${part.id}: ${name}`) ?? '';
    const open = openGaps(storm).filter((gap) => gap.biz === part.id);
    const drawn = flows.map((flow) => `<section class="lane" id="${ids.get(`${part.id}: ${flow.name}`)}"><h3>${esc(flow.name)}</h3>${drawFlow(flow, linkTo)}</section>`).join('');
    return `<section class="activity"><h2>${esc(part.id)} ${esc(part.name)}</h2>${open.length ? `<div class="loose">${open.map((gap) => `<div class="note hot"><small>${esc(gap.id)}</small>${esc(gap.case)}</div>`).join('')}</div>` : ''}${drawn}${loose.length ? `<div class="loose"><h4>단계에 붙지 않은 규칙</h4>${strips(loose)}</div>` : ''}</section>`;
  }).join('');
  for (const [, rule] of lanes.matchAll(/data-rule="([^"]+)"/g)) used.add(rule);
  for (const block of String(parts.document ?? parts.map((part) => part.text).join('\n\n')).split(/^(?=#{1,6} )/m)) { const head = block.match(/^#{1,6} ((?:INV|EX|AC)-\d+)[ \t]*([^\n]*)/); if (head && used.has(head[1])) texts[head[1]] = { title: head[2].trim(), text: block.split('\n').slice(1).join('\n').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim() }; }
  const nav = told.map(({ part, flows }) => `<span>${esc(part.id)}</span>${flows.map((flow) => `<a href="#${ids.get(`${part.id}: ${flow.name}`)}">${esc(flow.name)}</a>`).join('')}`).join('');
  return `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>이벤트 스토밍 보드</title><style>${STYLE}</style></head><body>
<header><div class="top"><h1>이벤트 스토밍 보드</h1><p>시간은 왼쪽에서 오른쪽으로 흐른다. 갈라진 줄은 그중 하나만 일어난다.</p><div class="tools"><label><input type="checkbox" id="rules" checked>규칙</label><label><input type="checkbox" id="infos" checked>볼 정보</label><button id="out" aria-label="작게">−</button><output id="size"></output><button id="in" aria-label="크게">+</button></div></div>
<div class="legend">${LEGEND.map(([kind, name, what]) => `<span><i class="${kind}"></i><b>${name}</b> ${what}</span>`).join('')}</div><nav aria-label="흐름">${nav}</nav></header>
<main id="view"><div id="board">${lanes}</div></main>
<aside id="panel" hidden><button id="close" aria-label="닫기">×</button><h2></h2><h3>이 자리에 필요한 내용</h3><ul></ul><h3>요구사항 원문</h3><p class="full"></p><p class="same"></p><a>요구사항 문서 열기</a></aside>
<script>{const TEXTS=${JSON.stringify(texts).replace(/</g, '\\u003c')},REQUIREMENTS=${JSON.stringify(requirements).replace(/</g, '\\u003c')};${SCRIPT}}</script></body></html>
`;
}

const STYLE = `
*{box-sizing:border-box}html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;background:#f3f1ec;color:#1d1d1b;font:16px/1.4 "Noto Sans KR","Apple SD Gothic Neo","Malgun Gothic",sans-serif;color-scheme:light}
header{background:#fff;border-bottom:1px solid #d5d1c7;padding:12px 20px 0;flex:none}
.top{display:flex;flex-wrap:wrap;align-items:center;gap:4px 18px}h1{font-size:20px;margin:0}.top p{margin:0;flex:1 1 260px;font-size:14px;color:#55524a}
.tools{display:flex;align-items:center;gap:10px;font-size:14px}.tools label{display:flex;gap:5px;align-items:center;min-height:36px;cursor:pointer}.tools button{width:36px;height:36px;font-size:20px;border:1px solid #b9b4a8;border-radius:6px;background:#fff;cursor:pointer}output{min-width:44px;text-align:center}
.legend{display:flex;flex-wrap:wrap;gap:4px 18px;font-size:13px;padding:8px 0;color:#55524a}.legend b{color:#1d1d1b}.legend i{display:inline-block;width:14px;height:14px;margin-right:6px;vertical-align:-2px;box-shadow:0 1px 2px #0004}
nav{display:flex;gap:6px;overflow-x:auto;padding-bottom:10px;font-size:14px;align-items:center}nav span{flex:none;font-weight:700;margin:0 4px}nav a{flex:none;color:inherit;text-decoration:none;border:1px solid #cfcabd;border-radius:99px;padding:5px 12px}nav a:hover{background:#f3f1ec}
#view{flex:1;overflow:auto;cursor:grab;position:relative}#view.drag{cursor:grabbing;user-select:none}#board{width:max-content;min-width:100%;padding:24px 60px 80px 24px}
h2,h3,h4{margin:0}.activity>h2{font-size:26px;position:sticky;left:24px;width:max-content;margin-bottom:18px}.lane{border-top:3px dashed #c9c3b4;padding:16px 0 44px;scroll-margin:8px}.lane>h3{font-size:22px;position:sticky;left:24px;width:max-content;margin-bottom:14px}
.line{display:flex;align-items:flex-start}.piece{position:relative;flex:none;padding-left:34px}.piece:first-child,.piece.bare{padding-left:0}
.piece:not(:first-child):not(.bare)::before{content:"";position:absolute;left:4px;width:20px;top:var(--b);border-top:3px solid #3b3933}.piece:not(:first-child):not(.bare)::after{content:"";position:absolute;left:21px;top:calc(var(--b) - 5px);border:6.5px solid transparent;border-left:9px solid #3b3933;border-right:0}
.row{position:relative;padding:0 0 26px 48px}.row:last-child{padding-bottom:0}.row::before{content:"";position:absolute;left:20px;top:0;bottom:0;border-left:3px solid #3b3933}.row:first-child::before{top:var(--b)}.row:last-child::before{bottom:auto;height:calc(var(--b) + 3px)}.row::after{content:"";position:absolute;left:4px;width:40px;top:var(--b);border-top:3px solid #3b3933}.row:not(:first-child)::after{left:20px;width:24px}
.short>.row:first-child .line::after{content:"";flex:1;margin-top:var(--b);border-top:3px solid #3b3933}
.note{position:relative;width:156px;min-height:112px;padding:12px;font-weight:600;font-size:15px;box-shadow:0 1px 1px #0002,2px 8px 9px -5px #0006;overflow-wrap:anywhere;word-break:keep-all}.note small{display:block;font-weight:400;font-size:13px;margin-top:8px;line-height:1.35}
.event{background:#ff9f45}.command{background:#6ccff6}.policy{background:#c69bd8}.info{background:#cfe57a}.hot{background:#f4718a}.rule{background:#fff3a3}.actor{background:#ffe93b}
.note.event{width:176px}.note.policy{width:236px}.note.info{width:166px;font-weight:400;font-size:13px}.info span{display:block;padding:2px 0}.info span+span{border-top:1px solid #0002}
.note.command{padding-bottom:52px}.note.command .actor{position:absolute;left:-14px;bottom:-10px;padding:7px 9px;max-width:158px;font-size:13px;box-shadow:1px 4px 5px -2px #0006;transform:rotate(-1.5deg)}
.pair{display:flex;gap:4px;align-items:flex-start}.block.act .rules{margin-top:22px}.note.hot{transform:rotate(-4deg);margin:6px 10px}
.rules{display:grid;gap:4px;margin-top:8px;max-width:236px}.act .rules{max-width:326px}.event+.rules{width:176px}
button.rule{font:inherit;font-size:13px;line-height:1.3;text-align:left;border:0;padding:6px 9px;cursor:pointer;box-shadow:0 1px 2px #0004;color:inherit}button.rule:hover,button.rule.lit{outline:3px solid #1d1d1b}button.rule.lit{background:#ffe04d}
.note.start{background:#fff;font-weight:400;font-size:14px;min-height:80px}.note.start small,.away small{margin:0 0 5px;font-weight:700}.note.start .then{margin-top:12px}.away{display:block;background:#fff;color:inherit;text-decoration:none;border:2px dashed #3b3933}a.away:hover{background:#ece8dd}
.end{display:inline-block;margin-top:38px;padding:4px 12px;border-radius:99px;background:#3b3933;color:#fff;font-size:13px;white-space:nowrap}.end.stop{background:#b3202f}
.part,.aside{border:2px solid #a8a291;background:#0000000a;padding:0 16px 18px}.part{margin-top:0}.part>h4,.aside>h4{height:${FRAME - 2}px;line-height:${FRAME - 4}px;font-size:15px;white-space:nowrap}h4 small{font-weight:400;font-size:13px;margin-left:10px}.aside{width:max-content;margin-top:26px;padding-top:6px;scroll-margin:8px}
.together{display:grid;gap:14px;border-right:3px solid #3b3933;padding-right:12px}.loose{display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin:8px 0 26px;max-width:1000px}
.no-rules .rules,.no-infos .note.info{display:none}:target>h3,:target>h4{text-decoration:underline 4px #ff9f45}
#panel{position:fixed;right:16px;bottom:16px;width:min(400px,calc(100vw - 32px));max-height:62vh;overflow:auto;background:#fff;border-top:10px solid #fff3a3;padding:14px 18px;box-shadow:0 8px 30px #0005;font-size:15px}#panel[hidden]{display:none}#panel h2{font-size:18px;padding-right:36px}#panel h3{font-size:14px;margin:12px 0 4px}#panel ul{margin:0;padding-left:18px}#panel p{margin:0}.full{white-space:pre-wrap}#panel .same{margin:12px 0;color:#55524a}#close{position:absolute;right:8px;top:6px;width:36px;height:36px;border:0;background:none;font-size:22px;cursor:pointer}
@media(max-width:600px){.legend{flex-wrap:nowrap;overflow-x:auto}.legend span{flex:none}}`;

const SCRIPT = `
const $=(id)=>document.getElementById(id),view=$('view'),board=$('board'),panel=$('panel');let size=innerWidth<700?.6:.8;
const zoom=(to,x=view.clientWidth/2,y=view.clientHeight/2)=>{const old=size;size=Math.min(1.6,Math.max(.15,to));const left=(view.scrollLeft+x)*size/old-x,top=(view.scrollTop+y)*size/old-y;board.style.zoom=size;$('size').textContent=Math.round(size*100)+'%';view.scrollTo(left,top)};
zoom(size,0,0);$('in').onclick=()=>zoom(size*1.2);$('out').onclick=()=>zoom(size/1.2);
view.addEventListener('wheel',(e)=>{if(!e.ctrlKey&&!e.metaKey)return;e.preventDefault();const r=view.getBoundingClientRect();zoom(size*(e.deltaY<0?1.1:1/1.1),e.clientX-r.left,e.clientY-r.top)},{passive:false});
for(const kind of ['rules','infos'])$(kind).onchange=(e)=>board.classList.toggle('no-'+kind,!e.target.checked);
let grab=null;view.addEventListener('pointerdown',(e)=>{if(e.pointerType==='mouse'&&e.button===0&&!e.target.closest('a,button'))grab=[e.clientX+view.scrollLeft,e.clientY+view.scrollTop]});
addEventListener('pointermove',(e)=>{if(!grab)return;view.classList.add('drag');view.scrollTo(grab[0]-e.clientX,grab[1]-e.clientY)});addEventListener('pointerup',()=>{grab=null;view.classList.remove('drag')});
const light=(rule)=>{let n=0;for(const b of board.querySelectorAll('button.rule')){const on=b.dataset.rule===rule;b.classList.toggle('lit',on);n+=on}return n};
board.addEventListener('click',(e)=>{const b=e.target.closest('button.rule');if(!b)return;const rule=b.dataset.rule,full=TEXTS[rule],n=light(rule);panel.querySelector('h2').textContent=b.textContent;panel.querySelector('ul').replaceChildren(...b.dataset.lines.split('\\n').map((t)=>Object.assign(document.createElement('li'),{textContent:t})));panel.querySelector('.full').textContent=full?full.text:'원문을 찾지 못했다.';panel.querySelector('.same').textContent=n>1?'이 규칙은 보드의 '+n+'곳에 붙어 있다. 모두 진하게 표시했다.':'이 규칙은 여기에만 붙어 있다.';panel.querySelector('a').href=REQUIREMENTS;panel.hidden=false;panel.scrollTop=0});
const shut=()=>{panel.hidden=true;light(null)};$('close').onclick=shut;addEventListener('keydown',(e)=>{if(e.key==='Escape')shut()});`;
