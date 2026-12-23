/**
 * Palco do compartilhamento de tela: a janela se divide, a tela compartilhada fica de
 * um lado e o escritório INTEIRO do outro (nada cobre nada). Em janela estreita ou em
 * pé, a divisão é em cima/embaixo.
 *
 * Tamanhos são de quem assiste: arrastar a divisória muda telas x escritório; com mais
 * de uma tela, há uma divisória entre cada uma. Duplo clique volta ao padrão.
 *
 * Embaixo das telas, um quadro por pessoa que está na conversa (setPeople).
 *
 * Só cuida de layout. Quem pode ver cada tela é decidido fora (VoiceManager).
 */
import { noFocus, officeRoot } from "./dock";
import { DrawLayer } from "./draw";

/** Alguém na conversa, já na ordem em que aparece. */
export type Person = {
  id: string;
  name: string;
  charId: number;
  speaking: boolean;
  micOn: boolean;
  hand: boolean;
  status: string; // ícone de quem não está livre; "" = livre
  note: string; // "Ocupado: gravando até 15h"
};

type Card = {
  name: string;
  el: HTMLDivElement;
  title: HTMLSpanElement;
  reopen: HTMLButtonElement; // só aparece na miniatura
  layer: DrawLayer; // o vídeo com laser e caneta por cima
  hasAudio: boolean;
  visible: boolean;
  minimized: boolean;
  weight: number; // fatia da altura entre as telas abertas
};

type Axis = "x" | "y";

const STYLE_ID = "stage-styles";
const STACKED = "(max-width: 760px), (orientation: portrait)";
const LS_RATIO: Record<Axis, string> = { x: "ev_stageRatioX", y: "ev_stageRatioY" };
const LS_PEOPLE = "ev_stagePeople";
const DEFAULT_PEOPLE = 116; // altura da fileira de pessoas, em px
const DEFAULT_RATIO: Record<Axis, number> = { x: 0.66, y: 0.45 };

/** Também usado pela janelinha flutuante, que copia este visual. */
export function injectStageStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = `
#stage,#stage-div{display:none;}
#app.split #stage{display:flex;flex-direction:column;min-width:0;min-height:0;background:#0d0c13;padding:8px;
  flex:0 0 clamp(240px,calc(var(--stage-x,.66) * 100%),calc(100% - 340px));}
#app.split #stage-div{display:block;flex:0 0 10px;cursor:col-resize;}
.st-div{position:relative;background:#221f30;touch-action:none;}
.st-div:hover,.st-div.drag{background:#caa44a;}
.st-div::after{content:"";position:absolute;left:50%;top:50%;width:3px;height:36px;border-radius:3px;
  background:#8a83a3;transform:translate(-50%,-50%);}
.st-div.h::after{width:36px;height:3px;}
.st-row-div{flex:0 0 10px;cursor:row-resize;background:none;}
.st-card{display:none;flex-direction:column;min-height:0;background:#15131d;border:1px solid #3a3550;
  border-radius:10px;overflow:hidden;}
.st-card.open{display:flex;}
.st-head{flex:none;display:flex;align-items:center;gap:8px;padding:6px 8px;font:13px system-ui,Segoe UI,sans-serif;color:#f0e6c8;}
.st-head span{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.st-head button{flex:none;width:30px;height:28px;font-size:14px;line-height:1;cursor:pointer;color:#fff;
  background:#2b2740;border:none;border-radius:7px;}
.st-head button:hover{background:#3b3558;}
.st-card .dl-view{flex:1 1 0;min-height:0;}
.st-card video{display:block;width:100%;height:100%;object-fit:contain;background:#000;cursor:pointer;}
.st-card:fullscreen{border:none;border-radius:0;}
/* o quadro é quadrado e segue a altura da fileira, que é o que se arrasta */
.st-people{flex:0 0 clamp(64px,var(--people,116px),45%);display:flex;gap:8px;overflow-x:auto;overflow-y:hidden;}
.st-person{position:relative;flex:none;height:100%;aspect-ratio:1;background:#221f30;border-radius:10px;
  overflow:hidden;border:2px solid transparent;}
.st-person:first-child{margin-left:auto;}
.st-person:last-child{margin-right:auto;}
.st-person.speaking{border-color:#4ade80;}
/* folha do personagem: 9x4 quadros; linha 2, coluna 0 = parado, de frente */
.st-person .av{position:absolute;inset:-14% 0 14% 0;background-size:900% 400%;background-position:0 66.667%;
  image-rendering:pixelated;}
.st-person .nm{position:absolute;left:0;right:0;bottom:0;padding:3px 6px;font:12px system-ui,Segoe UI,sans-serif;
  color:#fff;background:#000a;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.st-person .fl{position:absolute;top:4px;right:5px;font-size:13px;line-height:1;}
body.st-dragging{cursor:var(--st-cursor);}
body.st-dragging #stage video,body.st-dragging #stage canvas,body.st-dragging #game{pointer-events:none;}
/* MINIMIZADA: vira miniatura ao vivo no canto do escritório, com o convite pra reabrir
   escrito nela. O card não muda de lugar no DOM (vídeo removido e reinserido pausa): só
   passa a position:fixed, e o topo vem do placeMinis(). */
#app.mini:not(.split) #stage{display:contents;}
#app:not(.split) .st-people,#app:not(.split) [data-people]{display:none;}
.st-card.mini{display:flex;position:fixed;right:12px;width:236px;z-index:9001;border-color:#2a7a3a;
  box-shadow:0 6px 24px #000b;cursor:pointer;}
.st-card.mini .dl-view{flex:none;height:128px;}
.st-card.mini .st-head button{display:none;}
.st-reopen{display:none;border:none;cursor:pointer;color:#fff;background:#2a7a3a;padding:9px;
  font:600 13px system-ui,Segoe UI,sans-serif;}
.st-reopen:hover{background:#349a49;}
.st-card.mini .st-reopen{display:block;}
@media ${STACKED}{
  #app.split{flex-direction:column;}
  #app.split #stage{flex-basis:clamp(130px,calc(var(--stage-y,.45) * 100%),calc(100% - 260px));}
  #app.split #stage-div{cursor:row-resize;}
  #stage-div::after{width:36px;height:3px;}
}
`;
  document.head.appendChild(s);
}

/** Arrasto com captura de ponteiro; `move` recebe a posição absoluta na janela. */
export function onDrag(
  handle: HTMLElement,
  cursor: string,
  move: (x: number, y: number) => void,
  end?: () => void,
): void {
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("drag");
    document.body.style.setProperty("--st-cursor", cursor);
    document.body.classList.add("st-dragging");
    const onMove = (ev: PointerEvent) => move(ev.clientX, ev.clientY);
    // soltar é ouvido na JANELA: se a divisória sair do DOM no meio do arrasto (alguém
    // parou de compartilhar), o evento não chega nela e a tela ficava presa arrastando
    const stop = () => {
      handle.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      handle.classList.remove("drag");
      document.body.classList.remove("st-dragging");
      end?.();
    };
    handle.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  });
}

/** Um quadro por pessoa. Cada um só é tocado quando algo dele muda: dá pra chamar por frame. */
export class PeopleRow {
  private els = new Map<string, { el: HTMLDivElement; sig: string }>();

  constructor(private root: HTMLElement) {}

  set(list: Person[]): void {
    const seen = new Set<string>();
    for (const p of list) {
      seen.add(p.id);
      let e = this.els.get(p.id);
      if (!e) {
        const el = document.createElement("div");
        el.className = "st-person";
        for (const c of ["av", "nm", "fl"]) {
          const x = document.createElement("div");
          x.className = c;
          el.appendChild(x);
        }
        this.root.appendChild(el);
        e = { el, sig: "" };
        this.els.set(p.id, e);
      }
      const sig = `${p.name}|${p.charId}|${p.speaking}|${p.micOn}|${p.hand}|${p.status}|${p.note}`;
      if (sig === e.sig) continue;
      e.sig = sig;
      const [av, nm, fl] = e.el.children as unknown as HTMLElement[];
      // endereço completo: na janelinha flutuante um relativo não resolve
      av.style.backgroundImage = `url("${new URL(`assets/chars/char${p.charId}.png`, document.baseURI).href}")`;
      nm.textContent = p.name;
      fl.textContent = `${p.status}${p.hand ? "✋" : ""}${p.micOn ? "" : "🔇"}`;
      e.el.title = [p.name, p.note, p.micOn ? "" : "microfone desligado"].filter(Boolean).join(" · ");
      e.el.classList.toggle("speaking", p.speaking);
    }
    this.els.forEach((e, id) => {
      if (seen.has(id)) return;
      e.el.remove();
      this.els.delete(id);
    });
  }
}

class ShareStage {
  /** A área do escritório mudou de tamanho (o jogo precisa se remedir). */
  onLayout?: () => void;
  private cards = new Map<string, Card>();
  private app?: HTMLElement;
  private stage!: HTMLElement;
  private people!: HTMLDivElement;
  private row!: PeopleRow;
  private ratio: Record<Axis, number> = { ...DEFAULT_RATIO };

  private mount(): void {
    if (this.app) return;
    injectStageStyles();
    this.app = document.getElementById("app")!;
    this.stage = document.getElementById("stage")!;
    window.addEventListener("resize", () => this.placeMinis());
    for (const ax of ["x", "y"] as Axis[]) this.setRatio(ax, this.loadRatio(ax));

    this.mountPeople();

    const div = document.getElementById("stage-div")!;
    div.classList.add("st-div");
    onDrag(
      div,
      "move",
      (x, y) => {
        const r = this.app!.getBoundingClientRect();
        if (this.axis() === "x") this.setRatio("x", (x - r.left) / r.width);
        else this.setRatio("y", (y - r.top) / r.height);
      },
      () => this.saveRatio(this.axis()),
    );
    div.addEventListener("dblclick", () => {
      const ax = this.axis();
      this.setRatio(ax, DEFAULT_RATIO[ax]);
      this.saveRatio(ax);
    });
  }

  /** Fileira de pessoas no pé do palco, com a própria divisória. */
  private mountPeople(): void {
    this.people = document.createElement("div");
    this.people.className = "st-people";
    this.row = new PeopleRow(this.people);
    const d = document.createElement("div");
    d.className = "st-div st-row-div h";
    d.dataset.people = "";
    this.stage.append(d, this.people);

    const setH = (px: number) => this.stage.style.setProperty("--people", `${Math.round(px)}px`);
    const save = () => {
      try {
        localStorage.setItem(LS_PEOPLE, String(this.people.clientHeight));
      } catch {
        /* sem armazenamento: vale só nesta sessão */
      }
    };
    try {
      setH(Number(localStorage.getItem(LS_PEOPLE)) || DEFAULT_PEOPLE);
    } catch {
      setH(DEFAULT_PEOPLE);
    }
    onDrag(d, "row-resize", (_x, y) => setH(this.people.getBoundingClientRect().bottom - y), save);
    d.addEventListener("dblclick", () => {
      setH(DEFAULT_PEOPLE);
      save();
    });
  }

  /** O palco está aberto? (a cena só calcula as pessoas quando está) */
  isOpen(): boolean {
    return this.app?.classList.contains("split") ?? false;
  }

  /** Chamado por frame. */
  setPeople(list: Person[]): void {
    this.row.set(list);
  }

  private axis(): Axis {
    return window.matchMedia(STACKED).matches ? "y" : "x";
  }

  private loadRatio(ax: Axis): number {
    try {
      const v = Number(localStorage.getItem(LS_RATIO[ax]));
      return v > 0 && v < 1 ? v : DEFAULT_RATIO[ax];
    } catch {
      return DEFAULT_RATIO[ax];
    }
  }

  private saveRatio(ax: Axis): void {
    try {
      localStorage.setItem(LS_RATIO[ax], this.ratio[ax].toFixed(3));
    } catch {
      /* sem armazenamento: vale só nesta sessão */
    }
  }

  private setRatio(ax: Axis, v: number): void {
    // o mínimo de cada lado em px é garantido pelo clamp() do CSS
    this.ratio[ax] = Math.min(0.9, Math.max(0.1, v));
    this.app!.style.setProperty(`--stage-${ax}`, String(this.ratio[ax]));
    this.placeMinis();
    this.onLayout?.();
  }

  add(id: string, name: string, video: HTMLVideoElement, hasAudio: boolean): void {
    this.mount();
    this.remove(id);
    const el = document.createElement("div");
    el.className = "st-card";
    const head = document.createElement("div");
    head.className = "st-head";
    const title = document.createElement("span");
    const mk = (icon: string, tip: string, fn: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = icon;
      b.title = tip;
      b.onclick = fn;
      noFocus(b);
      return b;
    };
    // tela cheia do CARD inteiro (não só do vídeo): laser, caneta e botões vão junto
    const full = () => {
      if (document.fullscreenElement === el) void document.exitFullscreen().catch(() => {});
      else void el.requestFullscreen?.()?.catch(() => {});
    };
    const layer = new DrawLayer(id, video);
    const setMin = (min: boolean) => {
      card.minimized = min;
      layer.setTool("");
      if (min && document.fullscreenElement === el) full();
      this.layout();
    };
    head.append(
      title,
      ...layer.buttons,
      mk("🗕", "Minimizar", () => setMin(true)),
      mk("⛶", "Tela cheia (entrar ou sair)", full),
    );
    const reopen = mk("⤢ Abrir tela", "Voltar a tela pro lado do escritório", () => setMin(false));
    reopen.className = "st-reopen";
    video.onclick = () => (card.minimized ? setMin(false) : full());
    el.append(head, layer.el, reopen);
    this.stage.insertBefore(el, this.stage.querySelector("[data-people]"));
    const card: Card = { name, el, title, reopen, layer, hasAudio, visible: false, minimized: false, weight: 1 };
    this.cards.set(id, card);
    this.setAudio(id, hasAudio);
  }

  setAudio(id: string, hasAudio: boolean): void {
    const c = this.cards.get(id);
    if (!c) return;
    c.hasAudio = hasAudio;
    c.title.textContent = `🖥️ ${c.name} está compartilhando${hasAudio ? " 🔊" : ""}`;
    c.reopen.textContent = `⤢ Abrir tela de ${c.name}`;
  }

  /** Chamado por frame: só mexe no layout quando algo muda de fato. */
  setVisible(id: string, visible: boolean): void {
    const c = this.cards.get(id);
    if (!c || c.visible === visible) return;
    c.visible = visible;
    this.layout();
  }

  remove(id: string): void {
    const c = this.cards.get(id);
    if (!c) return;
    c.layer.destroy();
    c.el.remove();
    this.cards.delete(id);
    this.layout();
  }

  private layout(): void {
    this.stage.querySelectorAll(".st-row-div:not([data-people])").forEach((d) => d.remove());
    const open: Card[] = [];
    let minis = false;
    this.cards.forEach((c) => {
      const isOpen = c.visible && !c.minimized;
      c.el.classList.toggle("open", isOpen);
      const isMini = c.visible && c.minimized;
      c.el.classList.toggle("mini", isMini);
      minis ||= isMini;
      if (isOpen) open.push(c);
      else c.el.style.flex = "";
    });
    // Divisórias entram ENTRE os cards; o card nunca sai do lugar, porque um <video>
    // removido e reinserido no DOM pausa.
    open.forEach((c, i) => {
      c.el.style.flex = `${c.weight} 1 0`;
      if (i > 0) this.stage.insertBefore(this.rowDivider(open[i - 1], c), c.el);
    });
    this.app!.classList.toggle("split", open.length > 0);
    this.app!.classList.toggle("mini", minis);
    this.placeMinis();
    this.onLayout?.();
  }

  /** Empilha as miniaturas no canto superior direito do ESCRITÓRIO, abaixo dos avisos. */
  private placeMinis(): void {
    let top = officeRoot().getBoundingClientRect().top + 84;
    this.cards.forEach((c) => {
      if (!c.el.classList.contains("mini")) return;
      c.el.style.top = `${top}px`;
      top += c.el.offsetHeight + 8;
    });
  }

  private rowDivider(a: Card, b: Card): HTMLDivElement {
    const d = document.createElement("div");
    d.className = "st-div st-row-div h";
    const share = (frac: number) => {
      const sum = a.weight + b.weight;
      a.weight = sum * Math.min(0.85, Math.max(0.15, frac));
      b.weight = sum - a.weight;
      a.el.style.flex = `${a.weight} 1 0`;
      b.el.style.flex = `${b.weight} 1 0`;
    };
    onDrag(d, "row-resize", (_x, y) => {
      const top = a.el.getBoundingClientRect().top;
      const bottom = b.el.getBoundingClientRect().bottom;
      share((y - top) / (bottom - top));
    });
    d.addEventListener("dblclick", () => share(0.5));
    return d;
  }
}

export const shareStage = new ShareStage();
