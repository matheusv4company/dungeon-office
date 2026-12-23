/**
 * "Várias tarefas": uma linha vira um card. O TEXTO é a única fonte; mexer na prévia reescreve a
 * linha, então o que está escrito é sempre o que vai ser criado. Também mora aqui a lista das
 * tarefas que se repetem.
 */
import type { Room } from "../net/room";
import {
  addDays, describeRepeat, formatQuick, localToday, nextOccurrence, parseQuick, rebaseRepeat, repeatOptions, shortDate,
  type QuickTask,
} from "../util/quickadd";

export type RecurringTask = {
  id: string;
  title: string;
  assignee: string;
  client: string;
  repeat: string;
  lastRun: string;
  paused: boolean;
};
export type Plan = { templates: Array<{ id: string; name: string; text: string }>; recurring: RecurringTask[] };

export type BatchHost = {
  plan(): Plan;
  members(): string[];
  clients(): string[];
  ask(message: string, initial?: string): Promise<string | null>;
  /** cadastra cliente/membro novo na lista */
  register(field: "client" | "assignee", name: string): void;
  /** põe o conteúdo na janela do gestor e abre */
  modal(content: HTMLElement): void;
  close(): void;
};

type Field = "client" | "assignee";
const VAR = "{nome}";
const NEW = "\u0000novo"; // valor do "➕ novo…" nos seletores (nunca é nome de gente)

const STYLE_ID = "bt-styles";
function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = `
.kb-modal.bt{width:min(980px,94vw);color:#1f2937;font-size:14px;}
.bt-tabs{display:flex;align-items:center;gap:6px;margin-bottom:12px;flex-wrap:wrap;}
.bt-tabs h3{margin:0 auto 0 0;}
.bt button{font:600 13px system-ui,Segoe UI,sans-serif;cursor:pointer;border:none;border-radius:8px;padding:7px 12px;
  background:#eef0f4;color:#374151;}
.bt button.on{background:#1f2937;color:#fff;}
.bt button.go{background:#16a34a;color:#fff;}
.bt button.go:disabled{background:#c7cbd3;cursor:default;}
.bt button.warn{background:#d97706;color:#fff;}
.bt button.del{background:#fee2e2;color:#b91c1c;}
.bt-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;color:#4b5563;font-size:13px;}
.bt textarea{width:100%;box-sizing:border-box;min-height:132px;resize:vertical;font:15px/1.6 system-ui,Segoe UI,sans-serif;
  padding:10px 12px;border:1.5px solid #d1d5db;border-radius:9px;outline:none;}
.bt textarea:focus{border-color:#6366f1;}
.bt input,.bt select{font:13px system-ui;padding:6px 8px;border:1.5px solid #d1d5db;border-radius:7px;background:#fff;color:#1f2937;min-width:0;}
.bt-hint{font-size:12px;color:#6b7280;margin:5px 0 12px;line-height:1.5;}
.bt-hint b{color:#374151;}
.bt-rows{display:flex;flex-direction:column;gap:6px;max-height:34vh;overflow:auto;}
.bt-row{display:grid;grid-template-columns:minmax(0,1fr) 150px 150px 138px 160px;gap:6px;align-items:center;
  background:#f8f9fb;border-radius:8px;padding:7px 9px;}
.bt-row.bad{background:#fffbeb;box-shadow:inset 3px 0 #f59e0b;}
.bt-row.off{opacity:.6;}
.bt-row .t{font-weight:600;word-break:break-word;}
.bt-row .t small{display:block;font-weight:500;color:#b45309;font-size:12px;}
.bt-row .t small.ok{color:#6b7280;}
.bt-foot{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;}
.bt-foot .sp{flex:1;}
@media (max-width:820px){.bt-row{grid-template-columns:1fr 1fr;}.bt-row .t{grid-column:1/-1;}.bt-rows{max-height:none;}}
`;
  document.head.appendChild(s);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
function button(text: string, cls: string, run: (b: HTMLButtonElement) => void): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.onclick = () => run(b);
  return b;
}
/** Botão destrutivo: o 1º clique pergunta, o 2º faz. */
function confirmButton(text: string, ask: string, run: () => void): HTMLButtonElement {
  let armed = false;
  return button(text, "del", (b) => {
    if (armed) return run();
    armed = true;
    b.textContent = ask;
  });
}

export class BatchPanel {
  private root?: HTMLDivElement;
  private tab: "new" | "repeat" = "new";
  private text = ""; // sobrevive a fechar sem criar (clique fora, Esc)
  private name = ""; // o que entra no lugar de {nome}
  private tplId = "";
  private armed = false; // já avisou das linhas com problema
  private preview?: HTMLDivElement;
  private go?: HTMLButtonElement;

  constructor(
    private room: Room,
    private host: BatchHost,
  ) {
    injectStyles();
  }

  open(tab: "new" | "repeat" = "new"): void {
    this.tab = tab;
    this.root = el("div", "kb-modal bt");
    this.root.onclick = (e) => e.stopPropagation();
    this.draw();
    this.host.modal(this.root);
    this.root.querySelector("textarea")?.focus();
  }

  /** Modelos, repetições ou listas mudaram: redesenha, sem atrapalhar quem está digitando. */
  refresh(): void {
    if (!this.root?.isConnected) return;
    if (this.tab === "repeat" || !this.root.contains(document.activeElement)) this.draw();
  }

  private draw(): void {
    const root = this.root;
    if (!root) return;
    root.innerHTML = "";
    const tabs = el("div", "bt-tabs");
    const n = this.host.plan().recurring.length;
    const go = (tab: "new" | "repeat") => () => {
      this.tab = tab;
      this.draw();
    };
    tabs.append(
      el("h3", "", "➕ Várias tarefas"),
      button("Criar", this.tab === "new" ? "on" : "", go("new")),
      button(`🔁 Repetidas${n ? ` (${n})` : ""}`, this.tab === "repeat" ? "on" : "", go("repeat")),
    );
    root.appendChild(tabs);
    if (this.tab === "new") this.drawNew(root);
    else this.drawRepeat(root);
  }

  // ---------- criar ----------

  private drawNew(root: HTMLDivElement): void {
    const plan = this.host.plan();
    const tpl = plan.templates.find((t) => t.id === this.tplId);
    const area = el("textarea");
    const sync = () => {
      this.text = area.value;
      this.armed = false;
      nameLine.style.display = this.text.includes(VAR) ? "" : "none";
      this.drawPreview(area);
    };

    const models = el("div", "bt-line", "Modelos:");
    for (const t of plan.templates) {
      models.appendChild(
        button(t.name, t.id === this.tplId ? "on" : "", () => {
          this.text = this.text.trim() ? `${this.text.trimEnd()}\n${t.text}` : t.text;
          this.tplId = t.id;
          this.draw();
          root.querySelector<HTMLInputElement>(this.text.includes(VAR) ? ".bt-name" : "textarea")?.focus();
        }),
      );
    }
    if (!plan.templates.length) models.append("nenhum ainda. Escreva abaixo e salve como modelo.");
    root.appendChild(models);

    const nameLine = el("label", "bt-line", `Nome do trabalho (entra no lugar de ${VAR}):`);
    const name = el("input", "bt-name");
    name.style.cssText = "flex:1;min-width:180px;";
    name.value = this.name;
    name.placeholder = "ex.: Hooks de janeiro";
    name.oninput = () => {
      this.name = name.value;
      this.drawPreview(area);
    };
    nameLine.appendChild(name);
    root.appendChild(nameLine);

    area.value = this.text;
    area.placeholder = "Editar hooks D3 @Pessoa #Cliente sexta\nSubir criativos @Pessoa amanhã\nRelatório semanal toda segunda";
    area.oninput = sync;
    const hint = el("div", "bt-hint");
    hint.innerHTML =
      "Uma tarefa por linha. <b>@pessoa</b>, <b>#cliente</b> e, no fim, o prazo: <b>hoje</b>, <b>sexta</b>, <b>05/01</b>, " +
      "<b>+2</b> (dias úteis) ou <b>toda segunda</b> pra repetir. Os campos abaixo também mudam o texto.";
    root.append(area, hint);

    // completa de uma vez as linhas em que falta
    const fill = el("div", "bt-line", "Completar as que faltam:");
    const fillAll = (patch: (q: QuickTask) => Partial<QuickTask> | null) => {
      this.rewrite(area, (q) => (q.title ? patch(q) : null));
    };
    fill.append(
      this.picker("assignee", "", "responsável…", (v) => fillAll((q) => (q.assignee ? null : { assignee: v }))),
      this.picker("client", "", "cliente…", (v) => fillAll((q) => (q.client ? null : { client: v }))),
    );
    const due = el("input");
    due.type = "date";
    due.title = "Prazo";
    due.onchange = () => {
      const v = due.value;
      if (v) fillAll((q) => (q.due ? null : { due: v }));
      due.value = "";
    };
    fill.appendChild(due);
    root.appendChild(fill);

    this.preview = el("div", "bt-rows");
    const foot = el("div", "bt-foot");
    this.go = button("Criar", "go", () => this.create());
    foot.append(
      button("💾 Salvar como modelo", "", () => void this.saveTemplate()),
      ...(tpl
        ? [
            button(`Atualizar "${tpl.name}"`, "", (b) => {
              this.room.send("template:save", { id: tpl.id, name: tpl.name, text: this.text });
              b.textContent = "✓ Atualizado";
            }),
            confirmButton("🗑 Apagar modelo", `Apagar "${tpl.name}"?`, () => {
              this.room.send("template:delete", { id: tpl.id });
              this.tplId = "";
              this.draw();
            }),
          ]
        : []),
      el("div", "sp"),
      button("Cancelar", "", () => this.host.close()),
      this.go,
    );
    root.append(this.preview, foot);
    nameLine.style.display = this.text.includes(VAR) ? "" : "none";
    this.drawPreview(area);
  }

  private parse(line: string): QuickTask {
    return parseQuick(line, { members: this.host.members(), clients: this.host.clients() });
  }

  /** Reescreve as linhas em que `patch` devolver algo. */
  private rewrite(area: HTMLTextAreaElement, patch: (q: QuickTask, i: number) => Partial<QuickTask> | null): void {
    this.text = this.text
      .split("\n")
      .map((line, i) => {
        if (!line.trim()) return line;
        const q = this.parse(line); // com {nome} ainda no lugar
        const p = patch(q, i);
        if (!p) return line;
        const next = { ...q, ...p };
        if ("repeat" in p && p.repeat) next.due = nextOccurrence(p.repeat, next.due || localToday());
        return formatQuick(next);
      })
      .join("\n");
    area.value = this.text;
    this.armed = false;
    this.drawPreview(area);
  }

  /** Tarefas prontas pra criar, com o número da linha de onde saíram. */
  private items(): Array<QuickTask & { line: number }> {
    const name = this.name.trim();
    return this.text.split("\n").flatMap((raw, line) => {
      if (!raw.trim()) return [];
      const q = this.parse(raw);
      return [{ ...q, title: name ? q.title.split(VAR).join(name) : q.title, line }];
    });
  }

  private drawPreview(area: HTMLTextAreaElement): void {
    const box = this.preview;
    if (!box || !this.go) return;
    const items = this.items();
    const top = box.scrollTop;
    box.innerHTML = "";
    for (const q of items) {
      const set = (p: Partial<QuickTask>) => this.rewrite(area, (_q, i) => (i === q.line ? p : null));
      const row = el("div", `bt-row${q.warn.length ? " bad" : ""}`);
      const title = el("div", "t", q.title || "(sem nome)");
      for (const w of q.warn) title.appendChild(el("small", "", `⚠️ ${w.text}`));
      if (q.repeat) title.appendChild(el("small", "ok", `🔁 começa ${shortDate(q.due)} e volta sozinha`));
      const word = (f: Field) => q.warn.find((w) => w.field === f)?.word;
      const due = el("input");
      due.type = "date";
      due.value = q.due;
      due.onchange = () => {
        const repeat = rebaseRepeat(q.repeat, due.value);
        set({ due: due.value, ...(repeat !== q.repeat ? { repeat } : {}) });
      };
      row.append(
        title,
        this.picker("assignee", q.assignee, "ninguém", (assignee) => set({ assignee }), word("assignee")),
        this.picker("client", q.client, "sem cliente", (client) => set({ client }), word("client")),
        due,
        this.repeatPicker(repeatOptions(q.due, q.repeat), q.repeat, (repeat) => set({ repeat })),
      );
      box.appendChild(row);
    }
    box.scrollTop = top;

    const ready = items.filter((q) => q.title);
    const needName = this.text.includes(VAR) && !this.name.trim();
    const bad = ready.filter((q) => q.warn.length).length;
    this.go.disabled = !ready.length || needName;
    this.go.className = this.armed && bad ? "warn" : "go";
    this.go.textContent = needName
      ? "Falta o nome do trabalho"
      : this.armed && bad
        ? `${bad} com aviso. Criar assim mesmo?`
        : `Criar ${ready.length === 1 ? "1 tarefa" : `${ready.length} tarefas`}`;
  }

  private create(): void {
    const ready = this.items().filter((q) => q.title);
    if (!ready.length) return;
    if (!this.armed && ready.some((q) => q.warn.length)) {
      this.armed = true;
      const area = this.root?.querySelector("textarea");
      if (area) this.drawPreview(area);
      return;
    }
    this.room.send("task:createMany", {
      items: ready.map(({ title, assignee, client, due, repeat }) => ({ title, assignee, client, due, repeat })),
    });
    this.text = this.name = this.tplId = "";
    this.armed = false;
    this.host.close();
  }

  private async saveTemplate(): Promise<void> {
    if (!this.text.trim()) return;
    const name = (
      await this.host.ask(`Nome do modelo:\n(dica: escreva ${VAR} no texto onde muda a cada trabalho)`)
    )?.trim();
    if (name) this.room.send("template:save", { name, text: this.text });
  }

  // ---------- seletores ----------

  private picker(
    field: Field,
    value: string,
    empty: string,
    onPick: (v: string) => void,
    suggest = "", // nome digitado que não existe: já vem escrito no cadastro
  ): HTMLSelectElement {
    const sel = el("select");
    const names = field === "client" ? this.host.clients() : this.host.members();
    if (value && !names.includes(value)) names.push(value); // recém-cadastrado: a lista ainda não chegou
    sel.append(new Option(empty, ""), ...names.map((n) => new Option(n, n)));
    sel.add(new Option(field === "client" ? "➕ novo cliente…" : "➕ novo membro…", NEW));
    sel.value = value;
    sel.onchange = async () => {
      if (sel.value !== NEW) return onPick(sel.value);
      sel.value = value;
      const name = (await this.host.ask(`Nome do novo ${field === "client" ? "cliente" : "membro"}:`, suggest))?.trim();
      if (!name) return;
      this.host.register(field, name);
      onPick(name);
    };
    return sel;
  }

  private repeatPicker(
    options: Array<{ value: string; label: string }>,
    value: string,
    onPick: (v: string) => void,
  ): HTMLSelectElement {
    const sel = el("select");
    sel.title = "Repetir";
    for (const o of options) sel.add(new Option(o.label, o.value));
    sel.value = value;
    sel.onchange = () => onPick(sel.value);
    return sel;
  }

  // ---------- repetidas ----------

  private drawRepeat(root: HTMLDivElement): void {
    const list = this.host.plan().recurring;
    const box = el("div", "bt-rows");
    box.style.maxHeight = "60vh";
    const today = localToday();
    for (const r of list) {
      const set = (p: Partial<RecurringTask>) => this.room.send("recurring:set", { id: r.id, ...p });
      const row = el("div", `bt-row${r.paused ? " off" : ""}`);
      const title = el("div", "t", r.title);
      const next = nextOccurrence(r.repeat, r.lastRun >= today ? addDays(r.lastRun, 1) : today);
      title.appendChild(el("small", "ok", r.paused ? "⏸ pausada" : `próxima: ${shortDate(next)}`));
      const rules = new Set(["dia", "sem:1", "sem:2", "sem:3", "sem:4", "sem:5", `mes:${Math.min(28, Number(next.slice(8)))}`, r.repeat]);
      const acts = el("div");
      acts.style.cssText = "display:flex;gap:6px;";
      acts.append(
        button(r.paused ? "▶ Retomar" : "⏸ Pausar", "", () => set({ paused: !r.paused })),
        confirmButton("🗑", "Apagar?", () => this.room.send("recurring:delete", { id: r.id })),
      );
      row.append(
        title,
        this.picker("assignee", r.assignee, "ninguém", (assignee) => set({ assignee })),
        this.picker("client", r.client, "sem cliente", (client) => set({ client })),
        this.repeatPicker([...rules].map((value) => ({ value, label: describeRepeat(value) })), r.repeat, (repeat) => set({ repeat })),
        acts,
      );
      box.appendChild(row);
    }
    const hint = el("div", "bt-hint");
    hint.textContent = list.length
      ? "O card novo aparece no dia, em A fazer. Se o anterior ainda estiver aberto, não empilha outro."
      : 'Nenhuma ainda. Escreva "toda segunda" no fim de uma linha, ou escolha Repetir ao criar ou editar uma tarefa.';
    const foot = el("div", "bt-foot");
    foot.append(el("div", "sp"), button("Fechar", "", () => this.host.close()));
    root.append(hint, box, foot);
  }
}
