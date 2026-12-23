/**
 * Laser e caneta por cima de uma tela compartilhada. Quem vê a tela vê o traço, com o nome e a
 * cor de quem aponta. Some sozinho; nada fica guardado.
 *
 * As posições são relativas à IMAGEM (não ao quadro onde ela aparece), então caem no mesmo lugar
 * em qualquer tamanho de janela.
 */
import { noFocus } from "./dock";
import { contrast } from "./taskview";

type Tool = "laser" | "pen";
/** Pedaço do traço `s`; "end" = soltou. `pts` = x,y,x,y… de 0 a UNIT. */
export type DrawMsg = { share: string; k: Tool | "end"; s: number; pts: number[] };
type Who = { name: string; color: string };
type Stroke = { tool: Tool; who: Who; mine: boolean; pts: Array<{ x: number; y: number; t: number }>; last: number; done: boolean };

const UNIT = 10_000;
const SEND_MS = 50;
const HOLD_MS = 5000; // caneta: inteira por este tempo depois de soltar…
const FADE_MS = 1000; // …e some neste
const TRAIL_MS = 350; // rastro do laser
const SILENT_MS = 8000; // laser parado, ou quem desenhava caiu sem avisar
const MAX_POINTS = 600;
const MAX_STROKES = 40;

const STYLE_ID = "draw-styles";
export function injectDrawStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = `
.dl-view{position:relative;}
.dl-view canvas{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;touch-action:none;}
.dl-view.on canvas{pointer-events:auto;cursor:crosshair;}
button.dl-tool.on,button.dl-tool.on:hover{background:#caa44a!important;}
`;
  document.head.appendChild(s);
}

class DrawHub {
  /** A cena liga aqui: o envio, quem sou eu e quem é cada um. */
  send?: (m: DrawMsg) => void;
  whois?: (id: string) => Who | undefined;
  me = "";
  readonly layers = new Set<DrawLayer>();
  private seq = 0;

  nextStroke(): number {
    return ++this.seq;
  }

  /** Pinta em toda cópia aberta desta tela (palco, prévia, janelinha). */
  receive(by: string, m: DrawMsg): void {
    const who = this.whois?.(by);
    if (!who) return;
    for (const l of this.layers) if (l.share === m.share) l.apply(by, who, m);
  }
}
export const drawHub = new DrawHub();

export class DrawLayer {
  /** Vídeo + desenho; é o que entra na página no lugar do vídeo. */
  readonly el = document.createElement("div");
  /** Laser e caneta, pra quem hospeda pôr onde couber. */
  readonly buttons: HTMLButtonElement[];
  private canvas = document.createElement("canvas");
  private strokes = new Map<string, Stroke>();
  private tool: Tool | "" = "";
  private raf = 0;
  // traço que EU estou fazendo
  private stroke = 0;
  private out: number[] = [];
  private lastX = -1;
  private lastY = -1;
  private sentAt = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    readonly share: string,
    private video: HTMLVideoElement,
  ) {
    injectDrawStyles();
    this.el.className = "dl-view";
    this.el.append(video, this.canvas);
    const mk = (tool: Tool, icon: string, tip: string) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "dl-tool";
      b.dataset.tool = tool;
      b.textContent = icon;
      b.title = tip;
      b.onclick = () => this.setTool(this.tool === tool ? "" : tool);
      b.addEventListener("pointerdown", (e) => e.stopPropagation()); // o cabeçalho pode ser alça de arrasto
      noFocus(b);
      return b;
    };
    this.buttons = [
      mk("laser", "🔴", "Laser: aponte na tela, todos veem"),
      mk("pen", "✏️", "Caneta: risque a tela, some em alguns segundos"),
    ];
    this.bindPointer();
    drawHub.layers.add(this);
  }

  destroy(): void {
    this.setTool("");
    drawHub.layers.delete(this);
    this.strokes.clear();
  }

  setTool(tool: Tool | ""): void {
    this.finish();
    this.tool = tool;
    this.el.classList.toggle("on", !!tool);
    for (const b of this.buttons) b.classList.toggle("on", b.dataset.tool === tool);
  }

  // ---------- desenhar ----------

  private bindPointer(): void {
    const c = this.canvas;
    // com mouse o laser segue o ponteiro sem clicar; com o dedo, enquanto encosta
    const hovers = (e: PointerEvent) => this.tool === "laser" && e.pointerType === "mouse";
    c.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || hovers(e)) return;
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      this.begin(e);
    });
    c.addEventListener("pointermove", (e) => {
      if (this.stroke) this.push(e);
      else if (hovers(e)) this.begin(e);
    });
    const up = (e: PointerEvent) => {
      if (!hovers(e)) this.finish();
    };
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", up);
    c.addEventListener("pointerleave", (e) => {
      if (hovers(e)) this.finish();
    });
  }

  private begin(e: PointerEvent): void {
    this.finish();
    this.stroke = drawHub.nextStroke();
    this.lastX = this.lastY = -1;
    this.push(e);
  }

  private push(e: PointerEvent): void {
    if (!this.tool) return;
    const r = this.canvas.getBoundingClientRect();
    const box = this.imageBox(r.width, r.height);
    const fresh: number[] = [];
    const all = e.getCoalescedEvents?.() ?? [];
    for (const ev of all.length ? all : [e]) {
      const x = Math.round(((ev.clientX - r.left - box.x) / box.w) * UNIT);
      const y = Math.round(((ev.clientY - r.top - box.y) / box.h) * UNIT);
      if (x < 0 || y < 0 || x > UNIT || y > UNIT) continue; // tarja preta em volta da imagem
      if (Math.hypot(x - this.lastX, y - this.lastY) < 15) continue; // tremida, não movimento
      this.lastX = x;
      this.lastY = y;
      fresh.push(x, y);
    }
    if (!fresh.length) return;
    drawHub.receive(drawHub.me, { share: this.share, k: this.tool, s: this.stroke, pts: fresh }); // sem esperar a rede
    this.out.push(...fresh);
    if (!this.timer) this.timer = setTimeout(() => this.flush(), Math.max(0, this.sentAt + SEND_MS - Date.now()));
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.out.length || !this.tool) return;
    this.sentAt = Date.now();
    drawHub.send?.({ share: this.share, k: this.tool, s: this.stroke, pts: this.out.splice(0) });
  }

  private finish(): void {
    if (!this.stroke) return;
    this.flush();
    const end: DrawMsg = { share: this.share, k: "end", s: this.stroke, pts: [] };
    this.stroke = 0;
    drawHub.receive(drawHub.me, end);
    drawHub.send?.(end);
  }

  // ---------- mostrar ----------

  apply(by: string, who: Who, m: DrawMsg): void {
    const key = `${by}:${m.s}`;
    let st = this.strokes.get(key);
    if (m.k === "end") {
      if (st) st.done = true;
      return;
    }
    const now = Date.now();
    if (!st) {
      st = { tool: m.k, who, mine: by === drawHub.me, pts: [], last: now, done: false };
      this.strokes.set(key, st);
      // aba em segundo plano não pinta, então não limpa: segura o acúmulo aqui
      if (this.strokes.size > MAX_STROKES) this.strokes.delete(this.strokes.keys().next().value!);
    }
    const n = m.pts.length;
    // o pacote junta ~50ms de movimento: espalha no tempo pro rastro não sumir em blocos
    for (let i = 0; i + 1 < n; i += 2) {
      st.pts.push({ x: m.pts[i] / UNIT, y: m.pts[i + 1] / UNIT, t: now - SEND_MS * (1 - (i + 2) / n) });
    }
    if (st.pts.length > MAX_POINTS) st.pts.splice(0, st.pts.length - MAX_POINTS);
    st.last = now;
    this.kick();
  }

  /** Onde a imagem fica dentro do quadro (o vídeo é encaixado, com tarja). */
  private imageBox(w: number, h: number): { x: number; y: number; w: number; h: number } {
    const vw = this.video.videoWidth || 16;
    const vh = this.video.videoHeight || 9;
    const k = Math.min(w / vw, h / vh) || 1;
    return { x: (w - vw * k) / 2, y: (h - vh * k) / 2, w: vw * k, h: vh * k };
  }

  private kick(): void {
    // a janela é a de onde o quadro está: na janelinha flutuante, o relógio da aba para
    if (!this.raf) this.raf = (this.el.ownerDocument.defaultView ?? window).requestAnimationFrame(this.frame);
  }

  private frame = (): void => {
    this.raf = 0;
    const c = this.canvas;
    const g = c.getContext("2d");
    if (!g) return;
    const dpr = (this.el.ownerDocument.defaultView ?? window).devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const box = this.imageBox(w, h);
    const now = Date.now();
    this.strokes.forEach((st, key) => {
      if (!paint(g, box, st, now)) this.strokes.delete(key);
    });
    if (this.strokes.size) this.kick();
  };
}

/** Pinta um traço; false = já sumiu. */
function paint(g: CanvasRenderingContext2D, box: { x: number; y: number; w: number; h: number }, st: Stroke, now: number): boolean {
  const idle = now - st.last;
  const life = !st.done ? SILENT_MS : st.tool === "pen" ? HOLD_MS + FADE_MS : TRAIL_MS;
  if (idle > life) return false;
  const px = (p: { x: number; y: number }): [number, number] => [box.x + p.x * box.w, box.y + p.y * box.h];
  const size = Math.max(2.5, box.w * 0.0038);
  const [hx, hy] = px(st.pts[st.pts.length - 1]);
  g.lineCap = g.lineJoin = "round";

  if (st.tool === "pen") {
    g.globalAlpha = st.done && idle > HOLD_MS ? 1 - (idle - HOLD_MS) / FADE_MS : 1;
    g.beginPath();
    const p = st.pts.map(px);
    g.moveTo(...p[0]);
    for (let i = 1; i < p.length - 1; i++) {
      g.quadraticCurveTo(...p[i], (p[i][0] + p[i + 1][0]) / 2, (p[i][1] + p[i + 1][1]) / 2);
    }
    g.lineTo(hx, hy);
    // contorno escuro por baixo: a cor aparece em fundo claro e escuro
    for (const [style, extra] of [["#0009", 2.5], [st.who.color, 0]] as Array<[string, number]>) {
      g.strokeStyle = style;
      g.lineWidth = size + extra;
      g.stroke();
    }
  } else {
    if (st.done) g.globalAlpha = 1 - idle / TRAIL_MS;
    const base = g.globalAlpha;
    g.strokeStyle = g.fillStyle = st.who.color;
    g.lineWidth = size * 1.4;
    for (let i = st.pts.length - 1; i > 0; i--) {
      const age = now - st.pts[i].t;
      if (age > TRAIL_MS) break;
      g.globalAlpha = base * (1 - age / TRAIL_MS) * 0.7;
      g.beginPath();
      g.moveTo(...px(st.pts[i - 1]));
      g.lineTo(...px(st.pts[i]));
      g.stroke();
    }
    const dot = (r: number, a: number, style: string) => {
      g.globalAlpha = base * a;
      g.fillStyle = style;
      g.beginPath();
      g.arc(hx, hy, r, 0, Math.PI * 2);
      g.fill();
    };
    dot(size * 3.2, 0.3, st.who.color);
    dot(size * 1.7, 1, st.who.color);
    dot(size * 0.7, 0.9, "#fff");
    g.globalAlpha = base;
  }

  if (!st.mine && (st.tool === "laser" || !st.done || idle < 1500)) label(g, box, st.who, hx, hy, size);
  g.globalAlpha = 1;
  return true;
}

function label(g: CanvasRenderingContext2D, box: { x: number; w: number }, who: Who, x: number, y: number, size: number): void {
  const fs = Math.max(10, Math.min(15, box.w * 0.016));
  g.font = `600 ${fs}px system-ui, Segoe UI, sans-serif`;
  const text = who.name.length > 18 ? `${who.name.slice(0, 17)}…` : who.name;
  const w = g.measureText(text).width + fs;
  const gap = size * 3 + 4;
  // encostou na borda direita: a etiqueta passa pro outro lado
  const lx = x + gap + w > box.x + box.w ? x - gap - w : x + gap;
  const ly = y - fs * 0.8;
  g.fillStyle = who.color;
  g.beginPath();
  if (g.roundRect) g.roundRect(lx, ly, w, fs * 1.6, fs * 0.5);
  else g.rect(lx, ly, w, fs * 1.6);
  g.fill();
  g.fillStyle = contrast(who.color);
  g.textBaseline = "middle";
  g.fillText(text, lx + fs / 2, ly + fs * 0.85);
}
