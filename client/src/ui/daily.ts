/**
 * Daily: uma pessoa por vez, com o que ela fez, o que é pra hoje e o que vem depois. Tudo se
 * resolve em um clique (feito, próximo dia, travado).
 *
 * De quem é a vez mora no ESTADO da sala, então todo mundo que está com a daily aberta vê a
 * mesma pessoa, sem ninguém precisar compartilhar a tela. O KanbanBoard hospeda esta tela.
 */
import type { Room } from "../net/room";
import { amApprover } from "../net/config";
import { addBusinessDays, addDays, localToday, parseQuick, weekdayName } from "../util/quickadd";
import { contrast, overdueChip, type TaskView } from "./taskview";

/** Vaga da roda pras tarefas abertas sem responsável (espelha o OfficeRoom.ts). */
const NOBODY = "(sem responsável)";
const LONG_TURN_MS = 3 * 60_000; // a partir daqui o relógio da pessoa fica âmbar

export type DailyHost = {
  tasks(): TaskView[];
  members(): string[];
  clients(): string[];
  color(field: "client" | "assignee", name: string): string;
  ask(message: string): Promise<string | null>;
  edit(t: TaskView): void;
  canEdit(): boolean;
  /** voltar pro quadro */
  exit(): void;
};

type DailyState = {
  dailyStart: number;
  dailyBy: string;
  dailyOrder: string;
  dailyWho: string;
  dailyAt: number;
  dailySince: number;
  players: { forEach(cb: (p: { memberId?: string; charId?: number }) => void): void };
};

const STYLE_ID = "dy-styles";
function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = `
.dy{flex:1;min-height:0;display:none;flex-direction:column;background:#11101a;color:#f0e6c8;overflow:auto;}
.dy.on{display:flex;}
.dy button{font:600 13px system-ui,Segoe UI,sans-serif;cursor:pointer;border:none;border-radius:8px;}
.dy-head{display:flex;align-items:center;gap:12px;padding:14px 16px 8px;flex-wrap:wrap;}
.dy-nav{width:42px;height:42px;font-size:18px!important;background:#2f2b3a;color:#fff;}
.dy-nav:disabled{opacity:.35;cursor:default;}
.dy-av{width:56px;height:56px;border-radius:12px;display:flex;align-items:center;justify-content:center;
  font:700 24px system-ui;color:#fff;background-size:900% 400%;background-position:0 66.667%;image-rendering:pixelated;}
.dy-name{font:700 22px system-ui,Segoe UI,sans-serif;line-height:1.15;}
.dy-name small{display:block;font:13px system-ui;color:#a9a2bd;}
.dy-time{font:700 22px ui-monospace,Consolas,monospace;color:#cfc7e6;min-width:70px;text-align:right;}
.dy-time.long{color:#f5b942;}
.dy-sp{flex:1;}
.dy-ok{background:#16a34a;color:#fff;padding:9px 13px;}
.dy-end{background:#3a3340;color:#fff;padding:9px 13px;}
.dy-ring{display:flex;gap:6px;flex-wrap:wrap;padding:0 16px 10px;}
.dy-ring button{background:#221f30;color:#cfc7e6;padding:5px 11px;font-weight:500;}
.dy-ring button.cur{background:#b9892a;color:#fff;font-weight:700;}
.dy-ring button.seen::before{content:"✓ ";}
.dy-cols{flex:1;min-height:0;display:grid;grid-template-columns:1fr 1.5fr 1fr;gap:12px;padding:0 16px 16px;}
.dy-col{display:flex;flex-direction:column;min-height:0;background:#f4f5f7;border-radius:12px;padding:12px;color:#1f2937;}
.dy-col h4{margin:0 0 8px;font:700 14px system-ui,Segoe UI,sans-serif;}
.dy-col h4 span{color:#6b7280;font-weight:500;}
.dy-list{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:8px;}
.dy-card{background:#fff;border:1.5px solid #e5e7eb;border-left:4px solid #9ca3af;border-radius:9px;padding:10px 11px;}
.dy-card.hot{border-left-color:#dc2626;}
.dy-card.doing{border-left-color:#6366f1;}
.dy-card.stuck{border-left-color:#ef4444;background:#fff7f7;}
.dy-card .t{font:600 14px/1.3 system-ui,Segoe UI,sans-serif;cursor:pointer;word-break:break-word;}
.dy-card .t:hover{text-decoration:underline;}
.dy-card .m{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:6px;}
.dy-card .m .kb-chip{cursor:default;padding:2px 8px;font-size:11px;border:none;}
.dy-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px;}
.dy-acts button{padding:7px 11px;}
.dy-acts .done{background:#16a34a;color:#fff;}
.dy-acts .next{background:#e0e7ff;color:#3730a3;}
.dy-acts .stop{background:#fee2e2;color:#b91c1c;}
.dy-none{color:#6b7280;font:13px system-ui;padding:6px 2px;}
.dy-add{margin-top:10px;width:100%;box-sizing:border-box;font:14px system-ui;padding:9px 11px;border:1.5px solid #d1d5db;
  border-radius:9px;outline:none;}
.dy-add:focus{border-color:#6366f1;}
.dy-warn{font:12px system-ui;color:#b45309;min-height:16px;margin-top:4px;}
.dy-sum{max-width:760px;width:100%;margin:0 auto;padding:24px 16px;box-sizing:border-box;}
.dy-sum pre{white-space:pre-wrap;font:14px/1.5 system-ui,Segoe UI,sans-serif;background:#f4f5f7;color:#1f2937;border-radius:12px;padding:16px;}
@media (max-width:820px){.dy-cols{display:flex;flex-direction:column;flex:none;}.dy-list{overflow:visible;}.dy-col:nth-child(2){order:-1;}}
`;
  document.head.appendChild(s);
}

const norm = (n: string) => n.trim().toLowerCase();
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};

export class DailyView {
  readonly el = el("div", "dy");
  private live = el("div"); // a roda; some quando a daily acaba e dá lugar ao resumo
  private summary = el("div", "dy-sum");
  private avatar = el("div", "dy-av");
  private nameEl = el("div", "dy-name");
  private timeEl = el("div", "dy-time");
  private prev = el("button", "dy-nav", "◀");
  private next = el("button", "dy-nav", "▶");
  private approve = el("button", "dy-ok");
  private ring = el("div", "dy-ring");
  private cols: Array<{ title: HTMLElement; list: HTMLDivElement }> = [];
  private add = el("input", "dy-add");
  private warn = el("div", "dy-warn");
  private warnedFor = ""; // texto que já avisou: Enter de novo cria assim mesmo
  private seen = new Set<string>();
  private last?: { start: number; since: number; order: string[] }; // pra montar o resumo depois
  private clock?: ReturnType<typeof setInterval>;

  constructor(
    private room: Room,
    private host: DailyHost,
  ) {
    injectStyles();
    this.live.style.cssText = "display:flex;flex-direction:column;flex:1;min-height:0;";
    const head = el("div", "dy-head");
    const end = el("button", "dy-end", "Encerrar daily");
    end.onclick = () => this.room.send("daily:end", {});
    this.prev.title = "Anterior (seta ←)";
    this.next.title = "Próxima pessoa (seta →)";
    this.prev.onclick = () => this.step(-1);
    this.next.onclick = () => this.step(1);
    this.approve.onclick = () => this.room.send("task:verifyAll", {});
    head.append(this.prev, this.avatar, this.nameEl, this.next, this.timeEl, el("div", "dy-sp"), this.approve, end);

    const grid = el("div", "dy-cols");
    for (let i = 0; i < 3; i++) {
      const col = el("div", "dy-col");
      const title = el("h4");
      const list = el("div", "dy-list");
      col.append(title, list);
      if (i === 1) col.append(this.add, this.warn);
      this.cols.push({ title, list });
      grid.appendChild(col);
    }
    this.add.onkeydown = (e) => {
      e.stopPropagation(); // Esc/setas aqui são do campo, não da daily
      if (e.key === "Enter") this.create();
      else if (e.key === "Escape") this.add.blur();
    };
    this.live.append(head, this.ring, grid);
    this.el.append(this.live, this.summary);
  }

  private get st(): DailyState {
    return this.room.state as unknown as DailyState;
  }

  running(): boolean {
    return !!this.st?.dailyStart;
  }

  private order(): string[] {
    return this.st.dailyOrder.split("\n");
  }

  /** Começa a daily pra todos. A roda: quem está online, depois quem tem tarefa aberta. */
  start(): void {
    const open = this.host.tasks().filter((t) => !t.archived && t.col !== "feito");
    const online = new Set<string>();
    this.st.players.forEach((p) => p.memberId && online.add(p.memberId));
    const names = this.host.members();
    const order = [
      ...names.filter((n) => online.has(norm(n))),
      ...names.filter((n) => !online.has(norm(n)) && open.some((t) => t.assignee === n)),
    ];
    if (open.some((t) => !t.assignee)) order.push(NOBODY);
    this.room.send("daily:start", { order });
  }

  setVisible(on: boolean): void {
    this.el.classList.toggle("on", on);
    clearInterval(this.clock);
    document.removeEventListener("keydown", this.onKey);
    if (!on) {
      if (!this.running()) this.last = undefined; // resumo já visto
      return;
    }
    this.clock = setInterval(() => this.tick(), 1000);
    document.addEventListener("keydown", this.onKey);
  }

  private onKey = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement)?.closest?.("input,textarea,select") || document.querySelector(".kb-modal-bg.open")) return;
    if (e.key === "ArrowRight") this.step(1);
    else if (e.key === "ArrowLeft") this.step(-1);
  };

  private step(d: number): void {
    const o = this.order();
    const who = o[o.indexOf(this.st.dailyWho) + d];
    if (this.running() && who && this.host.canEdit()) this.room.send("daily:go", { who });
  }

  private tick(): void {
    if (!this.running()) return;
    const ms = Math.max(0, Date.now() - this.st.dailyAt);
    const s = Math.floor(ms / 1000);
    this.timeEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    this.timeEl.classList.toggle("long", ms > LONG_TURN_MS);
  }

  /** As três listas de uma pessoa. */
  private groups(who: string): { done: TaskView[]; now: TaskView[]; later: TaskView[] } {
    const today = localToday();
    const since = this.running() ? this.st.dailySince : (this.last?.since ?? 0);
    const mine = this.host.tasks().filter((t) => (who === NOBODY ? !t.assignee : t.assignee === who));
    const open = mine.filter((t) => !t.archived && t.col !== "feito");
    const isNow = (t: TaskView) => t.col === "fazendo" || t.col === "travado" || (!!t.due && t.due <= today);
    const by = (a: TaskView, b: TaskView) =>
      Number(a.col === "travado") - Number(b.col === "travado") ||
      (a.due || "9999").localeCompare(b.due || "9999") ||
      a.order - b.order;
    return {
      done: mine.filter((t) => t.col === "feito" && t.completedAt >= since).sort((a, b) => b.completedAt - a.completedAt),
      now: open.filter(isNow).sort(by),
      later: open.filter((t) => !isNow(t)).sort(by),
    };
  }

  render(): void {
    const on = this.running();
    this.live.style.display = on ? "flex" : "none";
    this.summary.style.display = on ? "none" : "";
    if (!on) {
      this.renderSummary();
      return;
    }
    const order = this.order();
    const who = this.st.dailyWho;
    if (this.last?.start !== this.st.dailyStart) this.seen.clear();
    this.last = { start: this.st.dailyStart, since: this.st.dailySince, order };
    this.seen.add(who);
    const at = order.indexOf(who);

    let charId = -1;
    this.st.players.forEach((p) => {
      if (p.memberId && p.memberId === norm(who)) charId = Number(p.charId) || 0;
    });
    this.avatar.style.backgroundImage = charId >= 0 ? `url("assets/chars/char${charId}.png")` : "";
    this.avatar.style.backgroundColor = charId >= 0 ? "#2f2b3a" : who === NOBODY ? "#4b5563" : this.host.color("assignee", who);
    this.avatar.textContent = charId >= 0 ? "" : who === NOBODY ? "?" : who[0].toUpperCase();
    this.nameEl.textContent = who === NOBODY ? "Sem responsável" : who;
    this.nameEl.appendChild(
      el("small", "", `${at + 1} de ${order.length}${who === NOBODY ? "" : charId >= 0 ? ", no escritório" : ", fora do escritório"}`),
    );
    this.prev.disabled = at <= 0;
    this.next.disabled = at >= order.length - 1;

    this.ring.innerHTML = "";
    for (const n of order) {
      const b = el("button", n === who ? "cur" : this.seen.has(n) ? "seen" : "", n === NOBODY ? "Sem responsável" : n);
      b.onclick = () => this.room.send("daily:go", { who: n });
      this.ring.appendChild(b);
    }

    const waiting = this.host.tasks().filter((t) => t.delivered && !t.verified && !t.archived).length;
    this.approve.style.display = amApprover() && waiting ? "" : "none";
    this.approve.textContent = `✓ Aprovar ${waiting === 1 ? "1 entrega" : `${waiting} entregas`}`;

    const g = this.groups(who);
    const nextDay = addBusinessDays(localToday(), 1);
    const nextLabel = nextDay === addDays(localToday(), 1) ? "➡️ Amanhã" : `➡️ ${cap(weekdayName(nextDay))}`;
    const quick = (t: TaskView, action: string) => () => this.room.send("task:quick", { id: t.id, action });
    this.fill(0, "✅ Feito desde a última daily", g.done, "Nada concluído ainda.", () => []);
    this.fill(1, "🎯 Hoje", g.now, "Nada pra hoje. Puxe algo ou crie abaixo.", (t) => [
      ["done", "✅ Feito", quick(t, "done")],
      ["next", nextLabel, quick(t, "tomorrow")],
      t.col === "travado"
        ? ["next", "▶️ Destravou", quick(t, "unblock")]
        : ["stop", "🚧 Travado", () => void this.block(t)],
    ]);
    this.fill(2, "🗓️ Depois", g.later, "Nada na fila.", (t) => [["next", "⬅️ Puxar pra hoje", quick(t, "today")]]);
    this.add.placeholder =
      who === NOBODY ? "+ nova tarefa (use @pessoa #cliente sexta)" : `+ nova tarefa pra ${who} (aceita #cliente e "sexta")`;
    this.tick();
  }

  private fill(
    i: number,
    title: string,
    items: TaskView[],
    empty: string,
    acts: (t: TaskView) => Array<[cls: string, label: string, run: () => void]>,
  ): void {
    const { title: h, list } = this.cols[i];
    h.textContent = `${title} `;
    h.appendChild(el("span", "", String(items.length)));
    const top = list.scrollTop;
    list.innerHTML = "";
    if (!items.length) list.appendChild(el("div", "dy-none", empty));
    const today = localToday();
    for (const t of items) {
      const hot = t.col !== "feito" && !!t.due && t.due < today;
      const card = el("div", `dy-card${t.col === "travado" ? " stuck" : hot ? " hot" : t.col === "fazendo" ? " doing" : ""}`);
      const name = el("div", "t", t.title || "(sem título)");
      name.onclick = () => this.host.edit(t);
      const meta = el("div", "m");
      if (t.client) {
        const c = el("span", "kb-chip", t.client);
        const base = this.host.color("client", t.client);
        c.style.background = base;
        c.style.color = contrast(base);
        meta.appendChild(c);
      }
      const late = overdueChip(t);
      if (late) meta.appendChild(late);
      else if (t.due && t.col !== "feito") meta.appendChild(el("span", "dy-none", `${t.due.slice(8, 10)}/${t.due.slice(5, 7)}`));
      if (t.col === "travado") meta.appendChild(el("span", "kb-chip od-block", `🚧 ${t.blockReason || "travado"}`));
      card.append(name, meta);
      const row = acts(t);
      if (row.length) {
        const box = el("div", "dy-acts");
        for (const [cls, label, run] of row) {
          const b = el("button", cls, label);
          b.onclick = run;
          box.appendChild(b);
        }
        card.appendChild(box);
      }
      list.appendChild(card);
    }
    list.scrollTop = top;
  }

  private async block(t: TaskView): Promise<void> {
    const reason = await this.host.ask("O que está travando? (ex.: aguardando cliente)\nO prazo fica pausado até destravar.");
    if (reason === null) return; // cancelou
    this.room.send("task:quick", { id: t.id, action: "block", reason });
  }

  private create(): void {
    const text = this.add.value.trim();
    if (!text) return;
    const q = parseQuick(text, { members: this.host.members(), clients: this.host.clients() });
    if (q.warn.length && this.warnedFor !== text) {
      this.warnedFor = text;
      this.warn.textContent = `${q.warn.map((w) => w.text).join("; ")}. Enter de novo cria assim mesmo.`;
      return;
    }
    const who = this.st.dailyWho;
    const { title, client, repeat } = q;
    const assignee = q.assignee || (who === NOBODY ? "" : who);
    this.room.send("task:createMany", { items: [{ title, client, repeat, assignee, due: q.due || localToday() }] });
    this.add.value = "";
    this.warn.textContent = "";
    this.warnedFor = "";
  }

  // ---------- resumo do fim ----------

  private renderSummary(): void {
    this.summary.innerHTML = "";
    if (!this.last) {
      this.summary.append(el("h3", "", "Nenhuma daily rolando agora."));
      return;
    }
    const text = this.summaryText(this.last);
    const bar = el("div");
    bar.style.cssText = "display:flex;gap:8px;";
    const copy = el("button", "dy-ok", "📋 Copiar pro WhatsApp");
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text);
        copy.textContent = "✓ Copiado";
      } catch {
        copy.textContent = "Não consegui copiar. Selecione o texto.";
      }
    };
    const back = el("button", "dy-end", "Voltar ao quadro");
    back.onclick = () => this.host.exit();
    bar.append(copy, back);
    this.summary.append(el("h3", "", "☀️ Daily encerrada"), el("pre", "", text), bar);
  }

  private summaryText(d: { start: number; order: string[] }): string {
    const out = [`*Daily de ${new Date(d.start).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })}*`];
    const names = (l: TaskView[]) => l.map((t) => t.title + (t.client ? ` (${t.client})` : "")).join(", ");
    for (const who of d.order) {
      const g = this.groups(who);
      const stuck = g.now.filter((t) => t.col === "travado");
      const now = g.now.filter((t) => t.col !== "travado");
      if (!g.done.length && !g.now.length) continue;
      out.push("", `*${who === NOBODY ? "Sem responsável" : who}*`);
      if (g.done.length) out.push(`✅ Feito: ${names(g.done)}`);
      if (now.length) out.push(`🎯 Hoje: ${names(now)}`);
      for (const t of stuck) out.push(`🚧 Travado: ${t.title}${t.blockReason ? `, ${t.blockReason}` : ""}`);
    }
    return out.join("\n");
  }
}

function cap(s: string): string {
  return s[0].toUpperCase() + s.slice(1);
}
