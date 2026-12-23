import { daysToDue } from "../util/overdue";

/** Card do gestor como a tela o vê, e as peças visuais usadas no quadro e na daily. */

export type TaskView = {
  id: string;
  title: string;
  desc: string;
  assignee: string;
  client: string;
  due: string;
  col: string;
  order: number;
  archived: boolean;
  completedAt: number; // ms em que ficou pronta (0 = ainda não)
  recurId: string; // nasceu de uma repetição (id da regra)
  unit: string; // "" | "ia" | "mkt"
  // F2 — gate de entrega
  delivered: boolean;
  deliveredBy: string;
  deliveryFormat: string; // "" | "drive" | "print" | "none"
  proof: string;
  deliverNote: string;
  verified: boolean;
  // F3 — nota da IA (pública só quando aprovada)
  aiScore: number;
  aiNote: string;
  // F4 — atraso amigável
  committedDue: number; // prazo congelado (ms); 0 = ainda não congelado, cai no due
  blockReason: string; // motivo do "Travado" (pausa o relógio)
  blockedMs: number; // tempo acumulado em "Travado" (estende o prazo)
  // F6 — progressão (peso pra PE)
  size: string; // "" | PP | P | M | G | GG
  clientWeight: number; // 70 | 100 | 150
};

// paleta fixa de cores p/ chips automaticos (consistente por nome)
const PALETTE = [
  "#ef4444", "#f97316", "#f59e0b", "#eab308", "#84cc16", "#22c55e", "#10b981",
  "#14b8a6", "#06b6d4", "#3b82f6", "#6366f1", "#8b5cf6", "#a855f7", "#d946ef",
  "#ec4899", "#f43f5e", "#0ea5e9", "#78716c",
];
export function autoHex(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
export function contrast(hex: string): string {
  const c = hex.replace("#", "");
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62 ? "#1f2937" : "#ffffff";
}

/** Monta o chip de prazo escalonado (ou null se não há nada a mostrar). Tom de SOCORRO, nunca culpa. */
export function overdueChip(t: TaskView): HTMLSpanElement | null {
  const d = daysToDue(t.due, t.col, t.blockedMs);
  if (d === null) return null; // feito/travado/sem prazo
  let cls: string, text: string, tip: string;
  if (d < 0) {
    const late = -d;
    if (late >= 6) {
      cls = "od-rescue";
      text = `🆘 ${late}d — resgate`;
      tip = "missão de resgate: quem pode ajudar a fechar?";
    } else {
      cls = "od-late";
      text = `🆘 ${late}d atrasada`;
      tip = "precisa de ajuda pra destravar?";
    }
  } else if (d === 0) {
    cls = "od-today";
    text = "📅 vence hoje";
    tip = "dá pra fechar hoje? 💪";
  } else if (d <= 2) {
    cls = "od-soon";
    text = `⏳ vence em ${d}d`;
    tip = "chegando — de olho 🙂";
  } else {
    return null; // mais de 2 dias: sem chip (não polui)
  }
  const sp = document.createElement("span");
  sp.className = `kb-chip ${cls}`;
  sp.textContent = text;
  sp.title = tip;
  return sp;
}
export function fmtDate(due: string): string {
  if (!due) return "";
  const d = new Date(`${due}T00:00:00`);
  if (Number.isNaN(d.getTime())) return due;
  return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
}
