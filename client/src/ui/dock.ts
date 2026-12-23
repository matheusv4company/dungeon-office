/**
 * Barra de ícones do escritório (DOM, centro inferior). Só ícones: o texto de cada
 * ação vive na dica ao passar o mouse (e no aria-label), e o estado vira cor.
 *
 * Mora DENTRO de #game: com alguém compartilhando a tela o escritório ocupa só parte
 * da janela, e a barra tem que centralizar no escritório, não na janela.
 */

/** off = desligado (risco vermelho) · on = ativo · wait = ativo em espera · error = falhou */
export type DockState = "idle" | "off" | "on" | "wait" | "busy" | "error";

const STYLE_ID = "dock-styles";

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = `
.dk-wrap{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);z-index:9000;
  width:max-content;max-width:calc(100% - 16px);display:flex;flex-direction:column;
  align-items:center;gap:6px;pointer-events:none;}
.dk-bar,.dk-emotes{pointer-events:auto;display:flex;flex-wrap:wrap;justify-content:center;
  background:#15131de6;border:1px solid #3a3550;box-shadow:0 4px 18px #0008;}
.dk-bar{gap:6px;padding:6px 8px;border-radius:16px;}
.dk-emotes{gap:2px;padding:3px 8px;border-radius:18px;}
.dk-emotes button{font-size:18px;line-height:1;background:none;border:none;cursor:pointer;padding:3px 5px;}
.dk-btn{position:relative;width:42px;height:42px;border:none;border-radius:11px;cursor:pointer;
  font-size:20px;line-height:1;color:#fff;background:#2b2740;padding:0;transition:background .15s;}
.dk-btn:hover{background:#3b3558;}
.dk-btn[data-state=on]{background:#2a7a3a;}
.dk-btn[data-state=wait]{background:#8a6d1f;}
.dk-btn[data-state=busy]{background:#555;cursor:progress;}
.dk-btn[data-state=off],.dk-btn[data-state=error]{background:#7a2a2a;}
.dk-btn[data-state=off]::before{content:"";position:absolute;left:8px;right:8px;top:20px;height:2px;
  border-radius:2px;background:#fff;transform:rotate(-45deg);box-shadow:0 0 0 1px #7a2a2a;}
.dk-btn::after{content:attr(aria-label);position:absolute;left:50%;bottom:calc(100% + 8px);
  transform:translateX(-50%);white-space:nowrap;font:12px system-ui,Segoe UI,sans-serif;color:#fff;
  background:#000d;border-radius:6px;padding:5px 9px;opacity:0;pointer-events:none;
  transition:opacity .12s;z-index:1;}
@media (hover:hover){.dk-btn:hover::after{opacity:1;}}
.dk-sep{width:1px;margin:6px 2px;background:#3a3550;}
`;
  document.head.appendChild(s);
}

/**
 * Clique sem FOCO: um botão focado é acionado pelo ESPAÇO, que aqui é a bola de fogo.
 * Sem isto, atirar logo depois de clicar no microfone mutava a pessoa.
 */
export function noFocus(el: HTMLElement): void {
  el.addEventListener("mousedown", (e) => e.preventDefault());
}

/** Contêiner do escritório: tudo que é HUD dele acompanha o tamanho dele. */
export function officeRoot(): HTMLElement {
  return document.getElementById("game") ?? document.body;
}

export class Dock {
  private wrap = document.createElement("div");
  private bar = document.createElement("div");
  private btns = new Map<string, HTMLButtonElement>();

  constructor() {
    injectStyles();
    this.wrap.className = "dk-wrap";
    this.bar.className = "dk-bar";
    this.wrap.appendChild(this.bar);
    officeRoot().appendChild(this.wrap);
  }

  add(id: string, icon: string, label: string, onClick: () => void): void {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "dk-btn";
    b.textContent = icon;
    b.setAttribute("aria-label", label);
    b.onclick = onClick;
    noFocus(b);
    this.bar.appendChild(b);
    this.btns.set(id, b);
  }

  separator(): void {
    const s = document.createElement("div");
    s.className = "dk-sep";
    this.bar.appendChild(s);
  }

  set(id: string, label: string, state: DockState = "idle", icon = ""): void {
    const b = this.btns.get(id);
    if (!b) return;
    b.setAttribute("aria-label", label);
    b.dataset.state = state;
    if (icon) b.textContent = icon;
  }

  /** Fileira de emojis, logo acima dos ícones. */
  addEmotes(list: readonly string[], onPick: (e: string) => void): void {
    const row = document.createElement("div");
    row.className = "dk-emotes";
    for (const e of list) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = e;
      b.title = "Reagir";
      b.onclick = () => onPick(e);
      noFocus(b);
      row.appendChild(b);
    }
    this.wrap.insertBefore(row, this.bar);
  }

  destroy(): void {
    this.wrap.remove();
  }
}
