import { Schema, type } from "@colyseus/schema";

/** Um card do kanban (gestor de tarefas). A chave no MapSchema e o proprio id. */
export class Task extends Schema {
  @type("string") id = "";
  @type("string") title = "";
  @type("string") desc = "";
  @type("string") assignee = ""; // responsavel
  @type("string") client = ""; // cliente
  @type("string") due = ""; // data de entrega "YYYY-MM-DD" (vazio = sem prazo)
  @type("string") col = "backlog"; // backlog | afazer | fazendo | travado | feito
  @type("number") order = 0; // posicao dentro da coluna (fracionaria; ordena asc)
  @type("boolean") archived = false; // arquivado (some do board, mas fica no historico)
  @type("string") unit = ""; // empresa dona da tarefa: "" | "ia" | "mkt"
  // --- gamificacao: carimbos de tempo do SERVIDOR (autoritativos, anti-gaming) ---
  @type("number") createdAt = 0; // ms na criacao
  @type("number") completedAt = 0; // ms da 1a vez que entrou em "feito" (0 = nunca; sticky)
  @type("number") committedDue = 0; // prazo (ms) congelado ao iniciar ("fazendo"); 0 = sem prazo
  @type("number") dueChanges = 0; // qtas vezes o prazo mudou apos sair do backlog (sinal de gaming)
  // --- entrega ao cliente ("Feito" sozinho NAO credita ponto) ---
  @type("boolean") delivered = false; // entregue ao cliente de verdade (≠ "feito" interno)
  @type("number") deliveredAt = 0; // ms da entrega (carimbo do SERVIDOR)
  @type("string") deliveredBy = ""; // quem marcou a entrega (memberId/nome)
  @type("string") proof = ""; // link do que foi entregue, opcional (clamp 300)
  @type("string") deliverNote = ""; // nota curta da entrega (clamp 280)
  // A aprovacao manual e a nota da IA sairam em 23/12/2026: hoje `verified` anda junto com
  // `delivered`, so pra aba aberta na versao anterior (e uma volta a ela) ainda ler certo.
  @type("boolean") verified = false;
  // Daqui pra baixo, so no arquivo (sem @type nao vai pro navegador): o historico delas.
  verifiedBy = "";
  verifiedAt = 0;
  aiScore = -1;
  aiNote = "";
  // --- gamificacao F4: atraso amigavel ---
  @type("string") blockReason = ""; // motivo curto do "Travado" (pausa o relogio de atraso)
  @type("number") blockedMs = 0; // tempo total (ms) parado em "Travado" — ESTENDE o prazo (relogio pausado de verdade)
  @type("number") blockedAt = 0; // ms de quando entrou no "Travado" atual (0 = nao bloqueado agora)
  // --- gamificacao F6: progressao (idempotencia do credito) ---
  @type("number") scoreAwarded = 0; // PE ja creditado por esta entrega (0 = nada; anti-credito-duplo)
  @type("string") awardedTo = ""; // memberId que RECEBEU o PE (pra estornar a pessoa CERTA mesmo se reassignar)
  @type("string") awardedWeek = ""; // semana (YYYY-Www) do credito (pra estornar na semana CERTA)
  @type("string") size = ""; // "PP|P|M|G|GG" (tamanho; default M no calculo se vazio)
  @type("number") clientWeight = 100; // 70|100|150 (×0.7/1.0/1.5)
  @type("string") recurId = ""; // nasceu de uma repetição (RecurringTask.id); "" = tarefa avulsa
}
