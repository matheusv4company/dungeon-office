/**
 * Lê uma tarefa escrita do jeito que se fala e separa as partes:
 *   "Editar hooks D3 @Alerrandro #Lucia sexta"
 *   "Relatório semanal @Pedro Bernardo toda segunda"
 *
 * Prazo e repetição só contam no FIM da linha, pra não comer pedaço de título ("Relatório de
 * segunda", "campanha de 07 de setembro"). Na dúvida deixa no título e avisa em `warn`: quem
 * chama mostra uma prévia editável.
 */
export type QuickTask = {
  title: string;
  assignee: string;
  client: string;
  due: string; // "YYYY-MM-DD" ou ""
  /** "" · "dia" (dias úteis) · "sem:1,3" (0=dom…6=sáb) · "mes:5". Mesmo formato do servidor. */
  repeat: string;
  warn: Array<{ field: "title" | "assignee" | "client"; text: string; word?: string }>;
};

export type QuickContext = { members: string[]; clients: string[]; today?: string };

const DAY_MS = 86_400_000;
const WEEKDAYS = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"];
const WEEKDAY_LABEL = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];

export function localToday(): string {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}
export function addDays(ymd: string, n: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}
export function weekdayOf(ymd: string): number {
  return new Date(`${ymd}T00:00:00Z`).getUTCDay();
}
/** Soma n dias úteis (sem feriados). */
export function addBusinessDays(ymd: string, n: number): string {
  let d = ymd;
  for (let i = 0; i < n; ) {
    d = addDays(d, 1);
    if (weekdayOf(d) % 6 !== 0) i++;
  }
  return d;
}
/** "seg, 28/12" */
export function shortDate(ymd: string): string {
  return `${WEEKDAY_LABEL[weekdayOf(ymd)].slice(0, 3)}, ${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;
}
export function weekdayName(ymd: string): string {
  return WEEKDAY_LABEL[weekdayOf(ymd)];
}

/** Minúsculas sem acento, MANTENDO o comprimento (os índices valem no texto original). */
export function fold(s: string): string {
  return s.replace(/[^\x00-\x7f]/g, (c) => (c.normalize("NFD")[0] ?? c)).toLowerCase();
}

/** Data válida ou "" (31/02 não vira 03/03). */
function ymd(y: number, m: number, d: number): string {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : "";
}

function dayOfMonth(day: number, from: string): string {
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  for (let i = 0; i < 12; i++) {
    const c = ymd(y, m, day);
    if (c && c >= from) return c;
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
  return "";
}

/** Primeira data >= from em que a regra cai. */
export function nextOccurrence(repeat: string, from: string): string {
  if (repeat.startsWith("mes:")) return dayOfMonth(Math.min(28, Number(repeat.slice(4)) || 1), from);
  const days = repeat === "dia" ? [1, 2, 3, 4, 5] : repeat.slice(4).split(",").map(Number);
  for (let i = 0; i < 7; i++) {
    const d = addDays(from, i);
    if (days.includes(weekdayOf(d))) return d;
  }
  return from;
}

export function describeRepeat(repeat: string): string {
  if (!repeat) return "";
  if (repeat === "dia") return "todo dia útil";
  if (repeat.startsWith("mes:")) return `todo dia ${repeat.slice(4)}`;
  const days = repeat.slice(4).split(",").map(Number);
  return `${days[0] % 6 ? "toda" : "todo"} ${days.map((n) => WEEKDAY_LABEL[n]).join(" e ")}`;
}

/** Opções de "Repetir" pra uma tarefa desta data (como no Google Agenda), mais a atual se for outra. */
export function repeatOptions(due: string, current = ""): Array<{ value: string; label: string }> {
  const day = due || localToday();
  const values = ["", "dia", `sem:${weekdayOf(day)}`, `mes:${Math.min(28, Number(day.slice(8, 10)))}`];
  if (!values.includes(current)) values.push(current);
  return values.map((value) => ({ value, label: value ? describeRepeat(value) : "não repete" }));
}

/** Trocou a data de uma tarefa semanal ou mensal: o dia em que ela repete acompanha. */
export function rebaseRepeat(repeat: string, due: string): string {
  if (due && /^sem:\d$/.test(repeat)) return `sem:${weekdayOf(due)}`;
  if (due && repeat.startsWith("mes:")) return `mes:${Math.min(28, Number(due.slice(8, 10)))}`;
  return repeat; // "dia" e várias vezes por semana não dependem da data
}

/** Volta a escrever a tarefa numa linha que o parseQuick lê igual. */
export function formatQuick(q: Omit<QuickTask, "warn">, today = localToday()): string {
  let when = q.due && `${q.due.slice(8, 10)}/${q.due.slice(5, 7)}`;
  if (when && q.due.slice(0, 4) !== today.slice(0, 4)) when += `/${q.due.slice(0, 4)}`;
  if (q.repeat && q.due === nextOccurrence(q.repeat, today)) when = ""; // a regra já diz
  return [q.title, q.assignee && `@${q.assignee}`, q.client && `#${q.client}`, when, describeRepeat(q.repeat)]
    .filter(Boolean)
    .join(" ");
}

/** Acha o nome registrado em que `rest` começa (o mais longo), ou o único que combina com a 1ª palavra. */
function matchName(rest: string, names: string[]): { name: string; len: number; many?: string[]; word: string } {
  const f = fold(rest);
  const ends = (n: number) => n >= f.length || /[\s,.;:!?)]/.test(f[n]);
  let best = "";
  for (const n of names) if (n.length > best.length && f.startsWith(fold(n)) && ends(n.length)) best = n;
  const word = /^[^\s,;]+/.exec(rest)?.[0].replace(/[.:!?)]+$/, "") ?? "";
  if (best) return { name: best, len: best.length, word };
  const w = fold(word);
  const hits = w ? names.filter((n) => fold(n).split(/\s+/).some((p) => p.startsWith(w))) : [];
  return hits.length === 1
    ? { name: hits[0], len: word.length, word }
    : { name: "", len: word.length, many: hits.length > 1 ? hits : undefined, word };
}

const WD = "(segunda|terca|quarta|quinta|sexta|sabado|domingo)s?(?:[- ]feiras?)?";

/** Repetição no fim do texto, ou null. */
function tailRepeat(f: string, today: string): { at: number; repeat: string } | null {
  let m = /(?:^|\s)todo (?:mes )?(?:no )?dia (\d{1,2})$/.exec(f);
  if (m && +m[1] >= 1 && +m[1] <= 31) return { at: m.index, repeat: `mes:${Math.min(28, +m[1])}` };
  m = /(?:^|\s)(?:todo dia(?: util)?|todos os dias(?: uteis)?|diariamente)$/.exec(f);
  if (m) return { at: m.index, repeat: "dia" };
  m = new RegExp(`(?:^|\\s)tod[ao]s?(?: as| os)? ${WD}(?:(?:\\s*,\\s*|\\s+e\\s+)${WD})*$`).exec(f);
  if (m) {
    const days = [...m[0].matchAll(new RegExp(WD, "g"))].map((x) => WEEKDAYS.indexOf(x[1]));
    return { at: m.index, repeat: `sem:${[...new Set(days)].sort().join(",")}` };
  }
  m = /(?:^|\s)(?:toda semana|semanalmente)$/.exec(f);
  if (m) return { at: m.index, repeat: `sem:${weekdayOf(today)}` };
  m = /(?:^|\s)(?:todo mes|mensalmente)$/.exec(f);
  if (m) return { at: m.index, repeat: `mes:${Math.min(28, Number(today.slice(8, 10)))}` };
  return null;
}

/** Data no fim do texto, ou null. */
function tailDate(f: string, today: string): { at: number; due: string } | null {
  const lead = "(?:^|\\s)(?:(?:ate|para|pra|p/|no|na|em)\\s+)?(?:o\\s+|a\\s+)?";
  const hit = (re: string) => new RegExp(lead + re + "$").exec(f);
  let m = hit("depois de amanha");
  if (m) return { at: m.index, due: addDays(today, 2) };
  m = hit("(hoje|amanha)");
  if (m) return { at: m.index, due: m[1] === "hoje" ? today : addDays(today, 1) };
  m = hit("\\+(\\d{1,2})");
  if (m) return { at: m.index, due: +m[1] ? addBusinessDays(today, +m[1]) : today };
  m = hit("(?:dia )?(\\d{1,2})/(\\d{1,2})(?:/(\\d{2}|\\d{4}))?");
  if (m) {
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : Number(today.slice(0, 4));
    let due = ymd(y, +m[2], +m[1]);
    // sem ano e já passou faz tempo: é do ano que vem (em dezembro, "10/01")
    if (due && !m[3] && due < addDays(today, -60)) due = ymd(y + 1, +m[2], +m[1]);
    if (due) return { at: m.index, due };
  }
  m = hit("dia (\\d{1,2})");
  if (m) {
    const due = dayOfMonth(+m[1], today);
    if (due) return { at: m.index, due };
  }
  m = hit(`(?:proxim[ao] )?${WD}(?: que vem)?`);
  // "relatório DE segunda", "reunião DA sexta": faz parte do título
  if (m && !/(?:^|\s)(?:de|da|do|das|dos|e)$/.test(f.slice(0, m.index))) {
    const ahead = (WEEKDAYS.indexOf(m[1]) - weekdayOf(today) + 7) % 7 || 7;
    return { at: m.index, due: addDays(today, ahead) };
  }
  return null;
}

export function parseQuick(line: string, ctx: QuickContext): QuickTask {
  const today = ctx.today ?? localToday();
  const out: QuickTask = { title: "", assignee: "", client: "", due: "", repeat: "", warn: [] };
  // marcador de lista colada de outro lugar
  let s = line.normalize("NFC").trim().replace(/^(?:[-*•–]\s+|\d{1,2}[.)]\s+|\[[ x]?\]\s*)+/i, "");

  for (let from = 0; ; ) {
    const i = s.slice(from).search(/(?:^|\s)[@#](?=\S)/);
    if (i < 0) break;
    const at = from + i + (/\s/.test(s[from + i]) ? 1 : 0);
    const isClient = s[at] === "#";
    const r = matchName(s.slice(at + 1), isClient ? ctx.clients : ctx.members);
    if (isClient && !r.name && /^\d/.test(r.word)) {
      from = at + 1; // "#22" é número, não cliente
      continue;
    }
    if (r.name) out[isClient ? "client" : "assignee"] = r.name;
    else {
      const text = r.many
        ? `"${r.word}" pode ser ${r.many.join(" ou ")}`
        : `${isClient ? "cliente" : "pessoa"} "${r.word}" não está na lista`;
      out.warn.push({ field: isClient ? "client" : "assignee", text, word: r.word });
    }
    s = `${s.slice(0, at)}${s.slice(at + 1 + r.len)}`;
    from = Math.max(0, at - 1);
  }
  s = s.replace(/\s+/g, " ").trim();

  const trimEnd = () => (s = s.replace(/[\s,;:–-]+$/, ""));
  trimEnd();
  for (let i = 0; i < 2; i++) {
    const rep = out.repeat ? null : tailRepeat(fold(s), today);
    if (rep) {
      out.repeat = rep.repeat;
      s = s.slice(0, rep.at);
      trimEnd();
      continue;
    }
    const d = out.due ? null : tailDate(fold(s), today);
    if (!d) break;
    out.due = d.due;
    s = s.slice(0, d.at);
    trimEnd();
  }
  if (out.repeat) out.due = nextOccurrence(out.repeat, out.due || today);
  out.title = s;
  if (!s) out.warn.push({ field: "title", text: "faltou o nome da tarefa" });
  return out;
}
