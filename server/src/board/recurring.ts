import { addDays, isBusinessDay, prevBusinessDay, weekdayOf } from "../util/dates";

/** Tarefa que volta sozinha. A primeira é um card comum; esta regra cria as seguintes. */
export type RecurringTask = {
  id: string;
  title: string;
  desc: string;
  assignee: string;
  client: string;
  /** "dia" (dias úteis) · "sem:1,3" (0=dom…6=sáb) · "mes:5" (1 a 28). Mesmo formato do quickadd.ts. */
  repeat: string;
  lastRun: string; // última data já atendida ("YYYY-MM-DD"); só cria dela pra frente
  paused: boolean;
};

/** Texto pronto de um conjunto de tarefas, no formato do quickadd.ts ("{nome}" vira o nome do trabalho). */
export type TaskTemplate = { id: string; name: string; text: string };

export const DEFAULT_TEMPLATES: TaskTemplate[] = [
  { id: "novo-criativo", name: "Novo criativo", text: "Roteiro: {nome} hoje\nEdição: {nome} +2\nSubir: {nome} +3" },
];

export function validRepeat(r: string): boolean {
  return /^(dia|sem:[0-6](,[0-6])*|mes:([1-9]|1\d|2[0-8]))$/.test(r);
}

/** A data mais recente (até hoje, inclusive) em que a regra caiu. */
function lastOccurrence(repeat: string, today: string): string {
  if (repeat === "dia") return isBusinessDay(today) ? today : prevBusinessDay(today);
  if (repeat.startsWith("mes:")) {
    const day = repeat.slice(4).padStart(2, "0");
    const thisMonth = `${today.slice(0, 7)}-${day}`;
    return thisMonth <= today ? thisMonth : `${addDays(`${today.slice(0, 7)}-01`, -1).slice(0, 7)}-${day}`;
  }
  const days = repeat.slice(4).split(",").map(Number);
  let d = today;
  while (!days.includes(weekdayOf(d))) d = addDays(d, -1);
  return d;
}

/**
 * Data da regra a atender agora, ou "". O servidor só roda com alguém no escritório: se ninguém
 * entrou no dia certo, atende na próxima entrada, e só a ocorrência MAIS RECENTE (não acumula).
 */
export function pendingRun(r: RecurringTask, today: string): string {
  if (r.paused) return "";
  const at = lastOccurrence(r.repeat, today);
  return at > r.lastRun ? at : "";
}
