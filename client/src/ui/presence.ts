/**
 * Status de cada um: Livre, Ocupado ou Almoço, com um recado curto. Ocupado e Almoço voltam a
 * Livre sozinhos: status esquecido engana mais do que status nenhum.
 */
import { noFocus, officeRoot } from "./dock";
import { notifier } from "./notify";

/** Campos do Player que dizem como a pessoa está. */
export type Seen = { status?: string; statusText?: string; away?: boolean };
type Saved = { status: string; text: string; at: number };

const KINDS = [
  { key: "", icon: "🟢", label: "Livre", line: "", hours: 12 },
  { key: "busy", icon: "🔴", label: "Ocupado", line: "Ocupado", hours: 2 },
  { key: "lunch", icon: "🍽️", label: "Almoço", line: "No almoço", hours: 2 },
];
const LS = "ev_status";
const LS_IDLE = "ev_idle";
const IDLE_MS = 10 * 60_000;
const BACK_FROM_LUNCH_MS = 5 * 60_000; // andou depois disto: voltou do almoço

const kind = (key?: string) => KINDS.find((k) => k.key === (key ?? "")) ?? KINDS[0];

/** Ícone de quem não está livre; "" = livre. */
export function statusIcon(p: Seen): string {
  if (p.status) return kind(p.status).icon;
  return p.away ? "🌙" : "";
}

/** "Ocupado: gravando até 15h"; "" = livre e sem recado. */
export function statusLine(p: Seen): string {
  return [kind(p.status).line || (p.away ? "Fora do computador" : ""), p.statusText].filter(Boolean).join(": ");
}

const STYLE_ID = "presence-styles";
function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = `
.pr-menu{position:absolute;bottom:112px;left:50%;transform:translateX(-50%);z-index:9999;width:310px;max-width:calc(100% - 16px);
  background:#15131d;border:1px solid #4a4468;border-radius:14px;padding:12px;color:#f0e6c8;
  font:13px system-ui,Segoe UI,sans-serif;box-shadow:0 8px 28px #000c;}
.pr-kinds{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;}
.pr-menu button{font:600 13px system-ui,Segoe UI,sans-serif;color:#fff;background:#2b2740;border:none;border-radius:9px;
  padding:9px 6px;cursor:pointer;}
.pr-menu button:hover{background:#3b3558;}
.pr-menu button.on{background:#caa44a;color:#1b1626;}
.pr-menu input{width:100%;margin:8px 0 2px;font:13px system-ui,Segoe UI,sans-serif;color:#fff;background:#221f30;
  border:1px solid #4a4468;border-radius:9px;padding:9px 10px;outline:none;user-select:text;-webkit-user-select:text;}
.pr-menu input:focus{border-color:#caa44a;}
.pr-note{color:#a9a2bd;font-size:12px;min-height:16px;margin-bottom:6px;}
.pr-opt{display:flex;align-items:center;gap:10px;border-top:1px solid #2b2740;padding:9px 0 0;margin-top:9px;}
.pr-opt div{flex:1;}
.pr-opt small{display:block;color:#a9a2bd;font-size:12px;}
.pr-opt button{padding:7px 12px;}
`;
  document.head.appendChild(s);
}

export type PresenceHost = {
  send(type: string, msg: unknown): void;
  /** meu status mudou: ícone na barra, nome e lista */
  changed(): void;
  toast(text: string): void;
};

type IdleDetectorLike = EventTarget & {
  userState: string;
  screenState: string;
  start(o: { threshold: number; signal: AbortSignal }): Promise<void>;
};
type IdleDetectorClass = { new (): IdleDetectorLike; requestPermission(): Promise<string> };
const Idle = (window as unknown as { IdleDetector?: IdleDetectorClass }).IdleDetector; // Chrome e Edge

export class Presence {
  private cur: Saved = { status: "", text: "", at: 0 };
  private isAway = false;
  private idle?: AbortController;
  private menu?: HTMLDivElement;
  private timer: ReturnType<typeof setInterval>;

  constructor(private host: PresenceHost) {
    injectStyles();
    try {
      const s = JSON.parse(localStorage.getItem(LS) || "{}") as Partial<Saved>;
      this.cur = { status: String(s.status ?? ""), text: String(s.text ?? ""), at: Number(s.at) || 0 };
    } catch {
      /* começa livre */
    }
    this.expire(false);
    this.timer = setInterval(() => this.expire(true), 30_000);
    if (localStorage.getItem(LS_IDLE) === "1") void this.watchIdle(false);
  }

  get mine(): Seen {
    return { status: this.cur.status, statusText: this.cur.text, away: this.isAway };
  }
  /** Não quer barulho agora. */
  get busy(): boolean {
    return this.cur.status === "busy";
  }
  /** Ícone e dica pro botão da barra. */
  get button(): { icon: string; label: string } {
    const k = kind(this.cur.status);
    return { icon: k.icon, label: `Seu status: ${statusLine(this.mine) || k.label}` };
  }

  /** Entrou (ou voltou) na sala: o servidor não guarda o status de quem cai. */
  announce(): void {
    if (this.cur.status || this.cur.text) this.host.send("status:set", { status: this.cur.status, text: this.cur.text });
    if (this.isAway) this.host.send("away:set", { away: true });
  }

  set(status: string, text = this.cur.text): void {
    this.cur = { status, text: text.trim().slice(0, 40), at: Date.now() };
    localStorage.setItem(LS, JSON.stringify(this.cur));
    this.host.send("status:set", { status, text: this.cur.text });
    this.host.changed();
  }

  /** Meu personagem andou: se eu estava no almoço, voltei. */
  moved(): void {
    if (this.cur.status !== "lunch" || Date.now() - this.cur.at < BACK_FROM_LUNCH_MS) return;
    this.set("", "");
    this.host.toast("🟢 De volta do almoço: seu status voltou pra Livre");
  }

  private expire(tell: boolean): void {
    const { status, text, at } = this.cur;
    if ((!status && !text) || Date.now() - at < kind(status).hours * 3_600_000) return;
    this.set("", "");
    if (tell && status) this.host.toast("🟢 Seu status voltou pra Livre (passaram 2 horas)");
  }

  // ---------- ausente sozinho ----------

  private async watchIdle(ask: boolean): Promise<boolean> {
    if (!Idle) return false;
    try {
      if (ask && (await Idle.requestPermission()) !== "granted") return false;
      const stop = new AbortController();
      const d = new Idle();
      d.addEventListener("change", () => {
        const away = d.userState === "idle" || d.screenState === "locked";
        if (away === this.isAway) return;
        this.isAway = away;
        this.host.send("away:set", { away });
        this.host.changed();
      });
      await d.start({ threshold: IDLE_MS, signal: stop.signal });
      this.idle = stop;
      return true;
    } catch {
      return false; // permissão retirada no navegador
    }
  }

  private stopIdle(): void {
    this.idle?.abort();
    this.idle = undefined;
    if (!this.isAway) return;
    this.isAway = false;
    this.host.send("away:set", { away: false });
    this.host.changed();
  }

  // ---------- menu ----------

  toggleMenu(): void {
    if (this.menu) this.closeMenu();
    else this.openMenu();
  }

  private onOutside = (e: PointerEvent): void => {
    // o botão da barra já alterna sozinho
    if (!(e.target as HTMLElement).closest?.(".pr-menu,.dk-bar")) this.closeMenu();
  };

  private closeMenu(): void {
    this.menu?.remove();
    this.menu = undefined;
    document.removeEventListener("pointerdown", this.onOutside, true);
  }

  private openMenu(): void {
    const m = document.createElement("div");
    m.className = "pr-menu";
    this.menu = m;
    officeRoot().appendChild(m);
    document.addEventListener("pointerdown", this.onOutside, true);
    this.drawMenu();
  }

  private drawMenu(): void {
    const m = this.menu;
    if (!m) return;
    m.innerHTML = "";
    const text = document.createElement("input");
    const pick = (status: string) => {
      this.set(status, text.value);
      this.drawMenu();
    };
    const kinds = document.createElement("div");
    kinds.className = "pr-kinds";
    for (const k of KINDS) kinds.appendChild(this.btn(`${k.icon} ${k.label}`, this.cur.status === k.key, () => pick(k.key)));
    text.type = "text";
    text.maxLength = 40;
    text.placeholder = "Recado (opcional): gravando até 15h";
    text.value = this.cur.text;
    text.onchange = () => pick(this.cur.status);
    text.onkeydown = (e) => {
      e.stopPropagation(); // letras aqui não andam com o personagem
      if (e.key === "Enter") text.blur();
      if (e.key === "Escape") this.closeMenu();
    };
    const note = document.createElement("div");
    note.className = "pr-note";
    note.textContent = this.busy
      ? "Quem te chamar avisa sem barulho. Volta pra Livre em 2 horas."
      : this.cur.status
        ? "Volta pra Livre quando você andar de novo."
        : "";
    m.append(kinds, text, note);

    if (notifier.supported) {
      const blocked = notifier.permission === "denied";
      m.appendChild(
        this.option(
          "🔔 Avisos do computador",
          blocked
            ? "Bloqueados no navegador: libere no ícone ao lado do endereço"
            : "Te chamam ou te passam tarefa e você está em outra janela",
          notifier.on,
          async () => {
            if (notifier.on) notifier.turnOff();
            else if (!(await notifier.turnOn())) this.host.toast("🔕 O navegador não liberou os avisos");
            this.drawMenu();
          },
        ),
      );
    }
    if (Idle) {
      m.appendChild(
        this.option("🌙 Ausente sozinho", "10 minutos sem mexer no computador ou tela bloqueada", !!this.idle, async () => {
          if (this.idle) {
            this.stopIdle();
            localStorage.setItem(LS_IDLE, "0");
          } else if (await this.watchIdle(true)) localStorage.setItem(LS_IDLE, "1");
          else this.host.toast("🌙 O navegador não liberou essa função");
          this.drawMenu();
        }),
      );
    }
  }

  private btn(label: string, on: boolean, run: () => void): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.classList.toggle("on", on);
    b.onclick = run;
    noFocus(b);
    return b;
  }

  private option(title: string, hint: string, on: boolean, run: () => void): HTMLDivElement {
    const row = document.createElement("div");
    row.className = "pr-opt";
    const t = document.createElement("div");
    const small = document.createElement("small");
    small.textContent = hint;
    t.append(title, small);
    row.append(t, this.btn(on ? "Ligado" : "Ligar", on, run));
    return row;
  }

  destroy(): void {
    clearInterval(this.timer);
    this.idle?.abort();
    this.closeMenu();
  }
}
