/**
 * Janelinha flutuante: fica por cima de qualquer programa, pra quem está trabalhando em outra
 * janela. Mostra quem está na conversa, o microfone, quem te chama e, apresentando a tela, o que
 * os outros apontam nela.
 *
 * Usa Document Picture-in-Picture (Chrome e Edge no computador). A aba do escritório fica parada
 * enquanto está escondida, então o relógio daqui é o da própria janelinha.
 */
import type { DockState } from "./dock";
import { DrawLayer, injectDrawStyles } from "./draw";
import { injectStageStyles, PeopleRow, type Person } from "./stage";

export type MiniHost = {
  /** a cada meio segundo, com a aba visível ou não */
  tick(): void;
  me(): string;
  people(): Person[];
  mic(): { label: string; state: DockState };
  toggleMic(): void;
  hand(): boolean;
  toggleHand(): void;
  /** minha tela, enquanto eu apresento */
  shared(): MediaStreamTrack | undefined;
  /** abriu ou fechou */
  changed(): void;
};

type PipApi = { requestWindow(o: { width: number; height: number }): Promise<Window> };
const pip = (window as unknown as { documentPictureInPicture?: PipApi }).documentPictureInPicture;

const CSS = `
*{box-sizing:border-box;}
body{margin:0;height:100vh;display:flex;flex-direction:column;gap:8px;padding:10px;background:#15131d;color:#f0e6c8;
  font:13px system-ui,Segoe UI,sans-serif;overflow:hidden;}
button{font:600 13px system-ui,Segoe UI,sans-serif;color:#fff;background:#2b2740;border:none;border-radius:9px;
  padding:9px 10px;cursor:pointer;}
button:hover{filter:brightness(1.2);}
.bar{display:flex;gap:6px;flex:none;}
.bar .mic{flex:1;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.mic[data-state=on]{background:#2a7a3a;}
.mic[data-state=wait]{background:#8a6d1f;}
.mic[data-state=off],.mic[data-state=error]{background:#7a2a2a;}
.hand.on{background:#caa44a;}
.call{flex:none;display:none;align-items:center;gap:8px;background:#caa44a;color:#1b1626;border-radius:9px;padding:8px 10px;font-weight:600;}
.call.on{display:flex;}
.call span{flex:1;}
.call button{background:#1b1626;padding:7px 10px;}
.st-people{flex:0 1 auto!important;min-height:56px;flex-wrap:wrap;justify-content:center;align-content:flex-start;
  overflow:hidden auto!important;scrollbar-width:thin;scrollbar-color:#4a4468 transparent;}
.st-person{margin:0!important;height:clamp(70px,calc((100vw - 52px)/4),126px)!important;} /* 4 por linha */
.dl-view{flex:1 1 90px;min-height:0;background:#000;border-radius:9px;overflow:hidden;}
.dl-view video{display:block;width:100%;height:100%;object-fit:contain;}
`;

export class MiniWindow {
  static readonly supported = !!pip;
  private win?: Window;
  private row?: PeopleRow;
  private mic!: HTMLButtonElement;
  private hand!: HTMLButtonElement;
  private call!: HTMLDivElement;
  private callTimer = 0;
  private share?: { track: MediaStreamTrack; layer: DrawLayer };
  private opening = false;

  constructor(private host: MiniHost) {}

  get isOpen(): boolean {
    return !!this.win;
  }

  async toggle(): Promise<void> {
    if (this.win) return this.close();
    if (!pip || this.opening) return;
    this.opening = true;
    try {
      // apresentando: abre mais alta, pra caber a prévia da tela
      this.build(await pip.requestWindow({ width: 330, height: this.host.shared() ? 380 : 210 }));
    } finally {
      this.opening = false;
    }
  }

  close(): void {
    this.win?.close(); // o pagehide limpa o resto
  }

  private build(win: Window): void {
    this.win = win;
    const doc = win.document;
    doc.title = "Escritório";
    // os quadros das pessoas e o desenho usam o mesmo visual da aba
    injectStageStyles();
    injectDrawStyles();
    for (const id of ["stage-styles", "draw-styles"]) {
      const s = document.getElementById(id);
      if (s) doc.head.appendChild(s.cloneNode(true));
    }
    const own = doc.createElement("style");
    own.textContent = CSS;
    doc.head.appendChild(own);

    const mk = (cls: string, text: string, title: string, run: () => void) => {
      const b = doc.createElement("button");
      b.className = cls;
      b.textContent = text;
      b.title = title;
      b.onclick = run;
      return b;
    };
    this.mic = mk("mic", "", "", () => {
      this.host.toggleMic();
      this.tick();
    });
    this.hand = mk("hand", "✋", "Levantar ou baixar a mão", () => {
      this.host.toggleHand();
      this.tick();
    });
    const bar = doc.createElement("div");
    bar.className = "bar";
    bar.append(this.mic, this.hand, mk("", "⤢", "Voltar pro escritório", () => window.focus()));
    this.call = doc.createElement("div");
    this.call.className = "call";
    const people = doc.createElement("div");
    people.className = "st-people";
    this.row = new PeopleRow(people);
    doc.body.append(this.call, bar, people);

    win.addEventListener("pagehide", () => {
      this.share?.layer.destroy();
      this.share = undefined;
      this.win = undefined;
      this.row = undefined;
      this.host.changed();
    });
    win.setInterval(() => this.tick(), 500);
    this.tick();
    this.host.changed();
  }

  private tick(): void {
    if (!this.win) return;
    this.host.tick();
    this.row?.set(this.host.people());
    const m = this.host.mic();
    this.mic.dataset.state = m.state;
    this.mic.textContent = m.label;
    this.mic.title = m.label;
    this.hand.classList.toggle("on", this.host.hand());

    const track = this.host.shared();
    if (track === this.share?.track) return;
    this.share?.layer.destroy();
    this.share?.layer.el.remove();
    this.share = undefined;
    if (!track) return;
    const video = this.win.document.createElement("video");
    video.muted = true;
    video.autoplay = true;
    video.srcObject = new MediaStream([track]);
    const layer = new DrawLayer(this.host.me(), video);
    this.win.document.body.appendChild(layer.el);
    void video.play().catch(() => {});
    this.share = { track, layer };
  }

  /** Aviso com botão (chamada, daily). Some sozinho. */
  alert(text: string, okLabel: string, onOk: () => void, ms: number): void {
    const win = this.win;
    if (!win) return;
    const t = win.document.createElement("span");
    t.textContent = text;
    const b = win.document.createElement("button");
    b.textContent = okLabel;
    const hide = () => this.call.classList.remove("on");
    b.onclick = () => {
      hide();
      window.focus();
      onOk();
    };
    this.call.replaceChildren(t, b);
    this.call.classList.add("on");
    win.clearTimeout(this.callTimer);
    this.callTimer = win.setTimeout(hide, ms);
  }

  /** Atendeu ou dispensou pela aba. */
  clearAlert(): void {
    if (this.win) this.call.classList.remove("on");
  }
}
