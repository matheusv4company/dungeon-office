import { Room, Client } from "colyseus";
import { MapSchema } from "@colyseus/schema";
import { OfficeState } from "../schema/OfficeState";
import { Player } from "../schema/Player";
import { Task } from "../schema/Task";
import { loadBoard, saveBoard, flushBoardSync, type TaskData, type ClientColor } from "../board/store";
import { pendingRun, validRepeat, type RecurringTask, type TaskTemplate } from "../board/recurring";
import {
  flushProgressSync,
  awardPE,
  clawbackPE,
  getProgressView,
  getMember,
  currentWeekKey,
  normId,
  verifyToken,
  accessOf,
  approverName,
  isApprover,
  listAccess,
  setAccess,
  type Access,
  type ProgressView,
} from "../progress/store";
import { getFlags } from "../gamification/flags";
import { reviewDelivery, type ProofImage } from "../gamification/aiReview";
import {
  loadVault,
  saveVault,
  flushVaultSync,
  parseVaultMarkdown,
  type VaultEntry,
  type EntryPub,
} from "../vault/store";
import { logVault, readVaultLog } from "../vault/log";
import { addBusinessDays, addDays, endOfDayBR, isBusinessDay, onTimeLimit, prevBusinessDay, todayBR } from "../util/dates";
import { AudibilityEngine, inReach, zoneAt, CHIME_ENTER, CHIME_EXIT, type AudPoint } from "../voice/audibility";
import { LkSubscriptions, type AudioSids } from "../voice/subscriptions";
import { issueVoiceNonce, revokeVoiceNonce } from "../voice/nonces";
import { MeetingScribe, type MeetingSession, type Utterance } from "../meetings/scribe";
import {
  summarizeMeeting,
  appendMeetingLog,
  readMeetingLog,
  readMeetingRaw,
  updateMeetingLogAta,
  type Ata,
} from "../meetings/summarize";

type JoinOptions = { name?: string; charId?: number; x?: number; y?: number; authToken?: string };
type MoveMsg = { x?: number; y?: number; dir?: number; moving?: boolean };
type CallMsg = { to?: string };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
// dimensoes do mapa em px (espelham client/OfficeScene: COLS*T x ROWS*T = 30*32 x 57*32)
const MAP_W = 960;
const MAP_H = 1824;
const COLS = new Set(["backlog", "afazer", "fazendo", "travado", "feito"]);
const UNITS = new Set(["", "ia", "mkt"]); // empresa dona da tarefa
const FORMATS = new Set(["drive", "print", "none"]); // formato da entrega
const EMOTES = new Set(["👍", "❤️", "😂", "🎉", "👏", "😮", "🔥", "✅"]); // F7 V2: whitelist de emoji
const IMG_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]); // print aceito pela visao
const SIZES = new Set(["", "PP", "P", "M", "G", "GG"]); // F6 — tamanho (T-shirt)
const WEIGHTS = new Set([70, 100, 150]); // F6 — peso do cliente (×0.7/1.0/1.5)
// F6 — Pontos de Entrega: PE_base = Tamanho × PesoCliente; modulado pelo FatorPrazo.
const SIZE_PE: Record<string, number> = { PP: 1, P: 2, M: 3, G: 5, GG: 8 };

// mesma paleta/hash do cliente (kanban.ts) — cor automatica deterministica por nome,
// usada ao auto-registrar um cliente/membro novo no respectivo registro de cores.
const PALETTE = [
  "#ef4444", "#f97316", "#f59e0b", "#eab308", "#84cc16", "#22c55e", "#10b981",
  "#14b8a6", "#06b6d4", "#3b82f6", "#6366f1", "#8b5cf6", "#a855f7", "#d946ef",
  "#ec4899", "#f43f5e", "#0ea5e9", "#78716c",
];
function autoHex(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

/** Vaga da daily pras tarefas abertas sem responsável (espelha client/ui/daily.ts). */
const NOBODY = "(sem responsável)";
const DAILY_MAX_MS = 3 * 3_600_000; // esqueceram aberta: encerra sozinha

const MAX_BATCH = 60; // tarefas por envio
const STATUSES = new Set(["", "busy", "lunch"]);
const DRAW_KINDS = new Set(["laser", "pen", "end"]);
const DRAW_PER_SECOND = 45; // o cliente manda até 20 pedaços por segundo
const MAX_RECURRING = 200;

type NewTask = {
  title?: string;
  desc?: string;
  assignee?: string;
  client?: string;
  due?: string;
  col?: string;
  repeat?: string;
};
type RemoveMsg = { name?: string; moveTo?: string };

export class OfficeRoom extends Room<OfficeState> {
  maxClients = 50;
  private taskSeq = 0;
  // Cofre de credenciais: array em MEMORIA, FORA do schema Colyseus (o estado vai pra todos,
  // inclusive convidados). As senhas NUNCA entram no schema nem em broadcast — so saem por
  // client.send pro solicitante. Carregado do disco (cifrado) no onCreate; persistido cifrado.
  private vaultEntries: VaultEntry[] = [];
  private vaultSeq = 0;
  private loginOf = new Map<string, string>(); // sessão -> login que provou o PIN (mesmo sem aprovação)
  // ---- F1: motor de audibilidade (quem RECEBE áudio de quem — decidido AQUI) ----
  private aud = new AudibilityEngine();
  // F2: motor SEPARADO pros avisos sonoros, com raio curto (entra 2,5 tiles / sai 3) —
  // o "ding" toca quando a pessoa chega perto DE VERDADE, não no raio de assinatura.
  private chimeAud = new AudibilityEngine(CHIME_ENTER, CHIME_EXIT);
  private lkSubs = new LkSubscriptions();
  private lkSids = new Map<string, AudioSids>(); // identity(sessionId) -> sids de áudio no LiveKit
  private appliedSubs = new Map<string, boolean>(); // "listener>speaker" -> último estado APLICADO
  private subFlight = new Map<string, { next?: boolean }>(); // applies em voo (1 por par; guarda a intenção mais nova)
  private lkRefreshing = false; // single-flight do refreshLkSids
  private lkDirty = false; // pedido de refresh chegou durante um refresh em voo
  private voiceReadyAt = new Map<string, number>(); // throttle do voice:ready por sessão
  private voiceReadyPending = new Set<string>(); // voice:ready coalescido pro fim da janela
  private emoteAt = new Map<string, number>(); // F7: último emote por cliente (rate limit)
  private drawRate = new Map<string, { since: number; n: number }>(); // laser/caneta por cliente
  // ---- F8: transcrição de reuniões ----
  private scribe = new MeetingScribe();
  private scribeSayAt = new Map<string, number>(); // rate limit do meeting:say por cliente
  private scribeRetrying = false; // single-flight do atas:retry
  private scribeRetryWaiters = new Set<Client>(); // quem pediu retry e espera a lista
  private removedClients = new Set<string>(); // tirados das listas do gestor (persistido)
  private removedMembers = new Set<string>();
  private lastDailyAt = 0; // começo da última daily (persistido)
  private lastDailySince = 0;
  private recurring: RecurringTask[] = []; // tarefas que se recriam sozinhas (persistido)
  private templates: TaskTemplate[] = []; // modelos de conjuntos de tarefas (persistido)
  private disposed = false; // sala descartada: continuações async não podem mais mutar estado
  private scribeRecSig = ""; // última assinatura das zonas gravando (broadcast só na mudança)

  async onCreate() {
    this.setState(new OfficeState());

    // carrega o board persistido do disco pro estado (sincroniza pra todos)
    const board = await loadBoard();
    for (const d of board.tasks) {
      const t = new Task();
      t.id = d.id;
      t.title = d.title;
      t.desc = d.desc;
      t.assignee = d.assignee;
      t.client = d.client;
      t.due = d.due;
      t.col = COLS.has(d.col) ? d.col : "backlog";
      t.order = Number(d.order) || 0;
      t.archived = !!d.archived;
      t.unit = UNITS.has(String(d.unit)) ? String(d.unit) : "";
      t.createdAt = Number(d.createdAt) || 0;
      t.completedAt = Number(d.completedAt) || 0;
      t.committedDue = Number(d.committedDue) || 0;
      t.dueChanges = Number(d.dueChanges) || 0;
      t.delivered = !!d.delivered;
      t.deliveredAt = Number(d.deliveredAt) || 0;
      t.deliveredBy = String(d.deliveredBy ?? "");
      t.deliveryFormat = String(d.deliveryFormat ?? "");
      t.proof = String(d.proof ?? "");
      t.deliverNote = String(d.deliverNote ?? "");
      t.verified = !!d.verified;
      t.verifiedBy = String(d.verifiedBy ?? "");
      t.verifiedAt = Number(d.verifiedAt) || 0;
      t.aiScore = typeof d.aiScore === "number" ? d.aiScore : -1;
      t.aiNote = String(d.aiNote ?? "");
      t.blockReason = String(d.blockReason ?? "");
      t.blockedMs = Number(d.blockedMs) || 0;
      t.blockedAt = Number(d.blockedAt) || 0;
      t.scoreAwarded = Number(d.scoreAwarded) || 0;
      t.awardedTo = String(d.awardedTo ?? "");
      t.awardedWeek = String(d.awardedWeek ?? "");
      // backfill p/ dados migrados (creditados antes de awardedTo existir): sem isso o estorno
      // não sabe de quem tirar. Deriva do assignee (melhor palpite) quando há crédito sem destino.
      if (t.scoreAwarded > 0 && !t.awardedTo) t.awardedTo = normId(t.assignee);
      t.size = SIZES.has(String(d.size)) ? String(d.size) : "";
      t.clientWeight = WEIGHTS.has(Number(d.clientWeight)) ? Number(d.clientWeight) : 100;
      t.recurId = String(d.recurId ?? "");
      this.state.tasks.set(t.id, t);
    }
    for (const c of board.clients) {
      if (c?.name && c?.color) this.state.clientColors.set(c.name, c.color);
    }
    for (const c of board.members) {
      if (c?.name && c?.color) this.state.memberColors.set(c.name, c.color);
    }
    // semeia os registros com clientes/membros que ja aparecem nos cards (pra ja
    // virem no dropdown, mesmo que nunca tenham recebido uma cor manual).
    this.removedClients = new Set(board.removedClients);
    this.removedMembers = new Set(board.removedMembers);
    this.lastDailyAt = board.lastDailyAt;
    this.recurring = board.recurring.filter((r) => r?.id && validRepeat(String(r.repeat)));
    this.templates = board.templates;
    this.state.tasks.forEach((t) => {
      if (!this.removedClients.has(t.client)) this.register(this.state.clientColors, t.client);
      if (!this.removedMembers.has(t.assignee)) this.register(this.state.memberColors, t.assignee);
    });

    // Cofre: carrega (decifra) as entradas do disco pra memoria. Fica FORA do schema.
    this.vaultEntries = loadVault();

    // Client-authoritative: cada cliente envia sua posicao; retransmitimos.
    this.onMessage("move", (client, msg: MoveMsg) => {
      const p = this.state.players.get(client.sessionId);
      if (!p) return;
      // valida/limita a posicao: ignora nao-finito (NaN/Infinity) e prende dentro do
      // mapa — um cliente bugado nao "teleporta" pra dentro da bolha de audio de outro.
      if (typeof msg.x === "number" && Number.isFinite(msg.x)) p.x = clamp(msg.x, 0, MAP_W);
      if (typeof msg.y === "number" && Number.isFinite(msg.y)) p.y = clamp(msg.y, 0, MAP_H);
      if (typeof msg.dir === "number") p.dir = clamp(msg.dir | 0, 0, 3);
      p.moving = !!msg.moving;
      p.t = Date.now(); // carimbo de frescor: muda a cada move (mesmo parado)
    });

    // "Chamar": avisa o alvo e manda a posicao autoritativa de quem chamou,
    // pra ele poder usar o "Ir ate" e se teletransportar ao lado.
    this.onMessage("call", (client, msg: CallMsg) => {
      const to = String(msg?.to ?? "");
      if (!to || to === client.sessionId) return;
      const caller = this.state.players.get(client.sessionId);
      const target = this.clients.find((c) => c.sessionId === to);
      if (!caller || !target) return;
      const tp = this.state.players.get(to);
      target.send("called", {
        from: client.sessionId,
        name: caller.name,
        x: caller.x,
        y: caller.y,
        quiet: tp?.status === "busy", // ocupado: aparece na tela, sem barulho
      });
      // quem chamou fica sabendo que talvez não venha resposta agora
      if (tp && (tp.status || tp.away)) {
        client.send("call:status", { name: tp.name, status: tp.status, statusText: tp.statusText, away: tp.away });
      }
    });

    this.onMessage("status:set", (client, msg: { status?: string; text?: string }) => {
      const p = this.state.players.get(client.sessionId);
      const status = String(msg?.status ?? "");
      if (!p || !STATUSES.has(status)) return;
      p.status = status;
      p.statusText = String(msg?.text ?? "").trim().slice(0, 40);
    });
    this.onMessage("away:set", (client, msg: { away?: boolean }) => {
      const p = this.state.players.get(client.sessionId);
      if (p) p.away = !!msg?.away;
    });

    // "Levantar a mao": marca/desmarca pedido pra falar (visivel a todos).
    this.onMessage("hand", (client, msg: { raised?: boolean }) => {
      const p = this.state.players.get(client.sessionId);
      if (p) p.handRaised = !!msg?.raised;
    });

    // F5: "chamar reforço" — pedido cooperativo pro time inteiro (exceto quem chamou).
    this.onMessage("help:call", (client) => {
      if (!getFlags().climate) return;
      const caller = this.state.players.get(client.sessionId);
      if (!caller) return;
      this.broadcast("help:called", { name: caller.name }, { except: client });
    });

    // "Bola de fogo": efeito efemero — so retransmite pros outros renderizarem.
    this.onMessage("fireball", (client, msg: { x?: number; y?: number; dir?: number }) => {
      this.broadcast(
        "fireball",
        {
          x: Number(msg?.x) || 0,
          y: Number(msg?.y) || 0,
          dir: clamp(Number(msg?.dir ?? 0) | 0, 0, 3),
        },
        { except: client },
      );
    });

    // "Acerto": quem lancou a bola reporta o alvo. Tira 20%; em 0, manda "died".
    this.onMessage("hit", (client, msg: { target?: string }) => {
      const id = String(msg?.target ?? "");
      if (!id || id === client.sessionId) return;
      const target = this.state.players.get(id);
      if (!target || target.hp <= 0) return;
      // F7: dano = poder do ATACANTE (20 baseline; 20..26 por nível com GAMIF_STATS on)
      const attacker = this.state.players.get(client.sessionId);
      const dmg = attacker?.dmg || 20;
      target.hp = Math.max(0, target.hp - dmg);
      if (target.hp <= 0) {
        this.clients.find((c) => c.sessionId === id)?.send("died", {});
      }
    });

    // ---------- gestor de tarefas (kanban) ----------

    this.onMessage(
      "task:create",
      (
        client,
        msg: {
          col?: string;
          title?: string;
          desc?: string;
          assignee?: string;
          client?: string;
          due?: string;
          unit?: string;
          size?: string;
          clientWeight?: number;
          repeat?: string;
        },
      ) => {
        const col = COLS.has(String(msg?.col)) ? String(msg.col) : "backlog";
        const { desc, assignee, client: who, due } = msg ?? {};
        const t = this.addTask({ title: String(msg?.title ?? "").trim() || "Nova tarefa", desc, assignee, client: who, due, col });
        t.unit = UNITS.has(String(msg?.unit)) ? String(msg.unit) : "";
        t.size = SIZES.has(String(msg?.size)) ? String(msg.size) : "";
        t.clientWeight = WEIGHTS.has(Number(msg?.clientWeight)) ? Number(msg.clientWeight) : 100;
        if (msg?.repeat) this.setRepeat(client, t, String(msg.repeat));
        this.notifyAssigned(client, [t]);
        this.persistBoard();
      },
    );

    this.onMessage(
      "task:update",
      (
        client,
        msg: {
          id?: string;
          title?: string;
          desc?: string;
          assignee?: string;
          client?: string;
          due?: string;
          col?: string;
          archived?: boolean;
          unit?: string;
          size?: string;
          clientWeight?: number;
          repeat?: string;
        },
      ) => {
        const t = this.state.tasks.get(String(msg?.id ?? ""));
        if (!t) return;
        if (typeof msg.title === "string") t.title = msg.title.slice(0, 200);
        if (typeof msg.desc === "string") t.desc = msg.desc.slice(0, 4000);
        const before = { client: t.client, assignee: t.assignee };
        if (typeof msg.assignee === "string") t.assignee = msg.assignee.slice(0, 60);
        if (typeof msg.client === "string") t.client = msg.client.slice(0, 60);
        if (typeof msg.due === "string") {
          const newDue = msg.due.slice(0, 10);
          if (newDue !== t.due && t.col !== "backlog") t.dueChanges++; // empurrou prazo apos comecar
          t.due = newDue;
          if (t.col !== "backlog") this.freezeCommittedDue(t); // congela se ainda nao tinha
        }
        if (typeof msg.archived === "boolean") t.archived = msg.archived;
        if (typeof msg.unit === "string" && UNITS.has(msg.unit)) t.unit = msg.unit;
        if (typeof msg.size === "string" && SIZES.has(msg.size)) t.size = msg.size;
        if (typeof msg.clientWeight === "number" && WEIGHTS.has(msg.clientWeight)) t.clientWeight = msg.clientWeight;
        // so quando MUDOU: o modal sempre manda os dois campos, e editar o titulo de um card
        // antigo nao pode devolver pra lista um cliente que foi removido
        if (t.client !== before.client) this.register(this.state.clientColors, t.client);
        if (t.assignee !== before.assignee) {
          this.register(this.state.memberColors, t.assignee);
          this.notifyAssigned(client, [t]);
        }
        if (COLS.has(String(msg?.col)) && msg.col !== t.col) {
          // trocou de coluna pelo modal: vai pro fim da coluna nova
          this.markColumn(t, String(msg.col)); // carimba ANTES de sobrescrever
          t.col = String(msg.col);
          let maxOrder = -1;
          this.state.tasks.forEach((x) => {
            if (x.col === t.col && x !== t && x.order > maxOrder) maxOrder = x.order;
          });
          t.order = maxOrder + 1;
        }
        if (typeof msg.repeat === "string") this.setRepeat(client, t, msg.repeat);
        this.persistBoard();
      },
    );

    this.onMessage("task:move", (_c, msg: { id?: string; col?: string; order?: number }) => {
      const t = this.state.tasks.get(String(msg?.id ?? ""));
      if (!t) return;
      if (COLS.has(String(msg?.col))) {
        this.markColumn(t, String(msg.col)); // carimba ANTES de sobrescrever
        t.col = String(msg.col);
      }
      if (typeof msg.order === "number" && Number.isFinite(msg.order)) t.order = msg.order;
      this.persistBoard();
    });

    this.onMessage("task:delete", (_c, msg: { id?: string }) => {
      const id = String(msg?.id ?? "");
      if (this.state.tasks.has(id)) {
        this.state.tasks.delete(id);
        this.persistBoard();
      }
    });

    // F6 (V2): duplicar card — clona o CONTEÚDO e reseta todo o ESTADO (a cópia nunca
    // herda entrega/verificação/PE — senão duplicar viraria jeito de forjar crédito).
    this.onMessage("task:duplicate", (_c, msg: { id?: string }) => {
      const src = this.state.tasks.get(String(msg?.id ?? ""));
      if (!src) return;
      const t = new Task();
      t.id = `t${Date.now().toString(36)}${(this.taskSeq++).toString(36)}`;
      t.title = `${src.title} (cópia)`.slice(0, 200);
      t.desc = src.desc;
      t.assignee = src.assignee;
      t.client = src.client;
      t.due = src.due;
      t.unit = src.unit;
      t.size = src.size;
      t.clientWeight = src.clientWeight;
      t.createdAt = Date.now();
      this.markColumn(t, src.col);
      t.col = src.col;
      // cópia em "travado" precisa do motivo (o chip do cliente lê blockReason; o prompt
      // de motivo só roda no task:move) — herda o do original
      if (src.col === "travado") t.blockReason = src.blockReason;
      // posiciona ESTRITAMENTE entre o original e o próximo card da coluna (ponto médio;
      // +0.5 fixo colidia com o vizinho de order inteiro e duplicar 2x empatava)
      let nextOrder = Infinity;
      this.state.tasks.forEach((x) => {
        if (x.col === src.col && x.order > src.order && x.order < nextOrder) nextOrder = x.order;
      });
      t.order = nextOrder === Infinity ? src.order + 1 : (src.order + nextOrder) / 2;
      this.state.tasks.set(t.id, t);
      this.persistBoard();
    });

    // ---------- F2: gate de entrega (escrow — "Feito" sozinho NAO credita) ----------

    // Entregar ao cliente: exige prova (link). Carimba deliveredAt no SERVIDOR (anti-forja).
    // Fica "aguardando verificacao" — nenhum ponto e creditado aqui (escrow).
    this.onMessage(
      "task:deliver",
      (
        client,
        msg: { id?: string; proof?: string; note?: string; format?: string; image?: string; imageType?: string },
      ) => {
        // F4 (V2): NENHUMA rejeicao e mais silenciosa — toda falha responde o MOTIVO
        // pro autor ("clicei e nada aconteceu" nunca mais). Inclusive flag desligado
        // (o cliente pode ter caido no default tudo-on se o /config falhou no boot).
        const fail = (reason: string) => client.send("task:deliverError", { reason });
        if (!getFlags().gate) return fail("A entrega ao cliente está desativada no servidor no momento.");
        const t = this.state.tasks.get(String(msg?.id ?? ""));
        if (!t || t.col !== "feito") return fail("A tarefa precisa estar na coluna Feito pra ser entregue.");
        if (t.delivered) return fail("Essa tarefa já foi entregue. Use Devolver antes de reentregar.");
        // 3 formatos: "drive" (link, IA confia) | "print" (imagem, IA VE) | "none" (sem comprovacao -> Matheus aprova)
        const format = FORMATS.has(String(msg?.format)) ? String(msg.format) : "drive";
        let proof = "";
        let image: ProofImage | undefined;
        if (format === "drive") {
          proof = String(msg?.proof ?? "").trim().slice(0, 300);
          if (!/^https?:\/\/\S+/i.test(proof)) return fail("Link inválido — cole um endereço que começa com http(s)://.");
        } else if (format === "print") {
          const data = String(msg?.image ?? "");
          const mt = String(msg?.imageType ?? "");
          if (!data || !IMG_TYPES.has(mt)) return fail("Imagem inválida — anexe um print PNG/JPG.");
          if (data.length > 8_000_000) return fail("Imagem grande demais (máx ~6MB) — tente um print menor.");
          image = { data, mediaType: mt as ProofImage["mediaType"] };
        }
        // format === "none": sem prova nem imagem (vai pra aprovacao manual do Matheus)
        // Sem trava de identidade na entrega (time de confiança): qualquer um marca entregue.
        this.markDelivered(client, t, format, proof, String(msg?.note ?? "").trim().slice(0, 280));
        this.persistBoard();
        // IA so pra drive/print. "none" NAO chama IA — fica aguardando a aprovacao do aprovador.
        if (format !== "none" && getFlags().aiReview) void this.runAiReview(t.id, client.sessionId, image);
      },
    );

    // Verificar (sign-off): libera o selo verde + carimba QUEM verificou (anti-forja simetrico;
    // base pro F6 sinalizar conluio). F2 nao credita ponto (isso e F6). O design permite o dono da
    // conta assinar a propria entrega, entao NAO bloqueio self-verify aqui — o carimbo fica de registro.
    this.onMessage("task:verify", (client, msg: { id?: string }) => {
      if (!getFlags().gate) return;
      const t = this.state.tasks.get(String(msg?.id ?? ""));
      if (!t || !t.delivered) return; // so verifica o que foi entregue
      if (!this.canSignOff(client, t)) return;
      this.signOff(client, t);
      this.persistBoard();
    });

    // Aprova de uma vez tudo que espera aprovação (daily).
    this.onMessage("task:verifyAll", (client) => {
      if (!getFlags().gate) return;
      let n = 0;
      this.state.tasks.forEach((t) => {
        if (!t.delivered || t.verified || t.archived || !this.canSignOff(client, t)) return;
        this.signOff(client, t);
        n++;
      });
      if (n) this.persistBoard();
    });

    // Um clique na daily: "done" (feita + entregue sem comprovação; aprovada junto se quem clicou
    // aprova), "tomorrow" (próximo dia útil), "today", "block" (com motivo) e "unblock".
    this.onMessage("task:quick", (client, msg: { id?: string; action?: string; reason?: string }) => {
      const t = this.state.tasks.get(String(msg?.id ?? ""));
      if (!t || t.archived) return;
      const go = (col: string) => {
        if (t.col === col) return;
        this.markColumn(t, col); // carimba ANTES de sobrescrever
        t.order = this.nextOrder(col);
        t.col = col;
      };
      const setDue = (due: string) => {
        if (t.due !== due && t.col !== "backlog") t.dueChanges++;
        t.due = due;
        if (t.col === "backlog") go("afazer");
      };
      switch (msg?.action) {
        case "done":
          go("feito");
          if (getFlags().gate && !t.delivered) {
            this.markDelivered(client, t, "none", "", "");
            if (this.canSignOff(client, t)) this.signOff(client, t);
          }
          break;
        case "tomorrow":
          setDue(addBusinessDays(todayBR(), 1));
          break;
        case "today":
          setDue(todayBR());
          break;
        case "block":
          go("travado");
          t.blockReason = String(msg.reason ?? "").trim().slice(0, 120);
          break;
        case "unblock":
          if (t.col === "travado") go("fazendo");
          break;
        default:
          return;
      }
      this.persistBoard();
    });

    // ---------- várias de uma vez, modelos e repetições ----------
    this.onMessage("task:createMany", (client, msg: { items?: NewTask[] }) => {
      const items = (Array.isArray(msg?.items) ? msg.items : []).slice(0, MAX_BATCH);
      const made: Task[] = [];
      for (const it of items) {
        const title = String(it?.title ?? "").trim();
        if (!title) continue;
        const { desc, assignee, client: who, due } = it; // só estes: o resto vem do navegador
        const t = this.addTask({ title, desc, assignee, client: who, due });
        if (it.repeat) this.setRepeat(client, t, String(it.repeat));
        made.push(t);
      }
      if (!made.length) return;
      this.notifyAssigned(client, made);
      this.persistBoard();
    });
    this.onMessage("plan:get", (client) => this.sendPlan(client));
    this.onMessage("template:save", (client, msg: { id?: string; name?: string; text?: string }) => {
      if (!this.canEditPlan(client)) return;
      const name = String(msg?.name ?? "").trim().slice(0, 60);
      const text = String(msg?.text ?? "").trim().slice(0, 4000);
      if (!name || !text) return;
      const old = this.templates.find((t) => t.id === msg.id);
      if (old) Object.assign(old, { name, text });
      else if (this.templates.length < 40) this.templates.push({ id: `m${Date.now().toString(36)}`, name, text });
      this.persistBoard();
      this.sendPlan();
    });
    this.onMessage("template:delete", (client, msg: { id?: string }) => {
      if (!this.canEditPlan(client)) return;
      this.templates = this.templates.filter((t) => t.id !== msg?.id);
      this.persistBoard();
      this.sendPlan();
    });
    this.onMessage(
      "recurring:set",
      (client, msg: { id?: string; assignee?: string; client?: string; repeat?: string; paused?: boolean }) => {
        const r = this.recurring.find((x) => x.id === msg?.id);
        if (!r || !this.canEditPlan(client)) return;
        if (typeof msg.assignee === "string") r.assignee = msg.assignee.slice(0, 60);
        if (typeof msg.client === "string") r.client = msg.client.slice(0, 60);
        const revived = msg.paused === false && r.paused;
        if (typeof msg.paused === "boolean") r.paused = msg.paused;
        const changed = typeof msg.repeat === "string" && msg.repeat !== r.repeat && validRepeat(msg.repeat);
        if (changed) r.repeat = String(msg.repeat);
        // regra nova ou retomada vale de hoje em diante: não cobra o dia que já passou
        const yesterday = addDays(todayBR(), -1);
        if ((revived || changed) && r.lastRun < yesterday) r.lastRun = yesterday;
        this.runRecurring();
        this.persistBoard();
        this.sendPlan();
      },
    );
    this.onMessage("recurring:delete", (client, msg: { id?: string }) => {
      if (!this.canEditPlan(client)) return;
      this.recurring = this.recurring.filter((x) => x.id !== msg?.id);
      this.persistBoard();
      this.sendPlan();
    });
    if (this.runRecurring()) this.persistBoard();
    this.clock.setInterval(() => {
      if (!this.runRecurring()) return;
      this.persistBoard();
      this.sendPlan();
    }, 5 * 60_000);

    // ---------- daily ----------
    this.onMessage("daily:start", (client, msg: { order?: unknown }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p?.memberId) {
        client.send("board:error", { reason: "Só quem entrou com nome e PIN pode começar a daily." });
        return;
      }
      if (this.state.dailyStart) return; // já tem uma rolando: quem clicou só passa a acompanhar
      const asked = Array.isArray(msg?.order) ? msg.order.map(String) : [];
      const order = [...new Set(asked)].filter((n) => n === NOBODY || this.state.memberColors.has(n));
      if (!order.length) order.push(...this.state.memberColors.keys());
      if (!order.length) return;
      const now = Date.now();
      const gap = now - this.lastDailyAt;
      // recomeçou logo depois de encerrar: continua valendo o "desde" de antes
      if (gap > 2 * 3_600_000 || !this.lastDailySince) {
        this.lastDailySince =
          gap < 5 * 86_400_000 ? this.lastDailyAt : Date.parse(`${prevBusinessDay(todayBR())}T00:00:00-03:00`);
      }
      this.state.dailySince = this.lastDailySince;
      this.state.dailyBy = p.name;
      this.state.dailyOrder = order.join("\n");
      this.state.dailyWho = order[0];
      this.state.dailyAt = now;
      this.state.dailyStart = now; // por último: é o que liga a tela da daily nos clientes
      this.broadcast("daily:started", { by: p.name }, { except: client });
    });
    this.onMessage("daily:go", (client, msg: { who?: string }) => {
      const who = String(msg?.who ?? "");
      if (!this.state.players.get(client.sessionId)?.memberId) return;
      if (!this.state.dailyStart || who === this.state.dailyWho) return;
      if (!this.state.dailyOrder.split("\n").includes(who)) return;
      this.state.dailyWho = who;
      this.state.dailyAt = Date.now();
    });
    this.onMessage("daily:end", (client) => {
      if (this.state.players.get(client.sessionId)?.memberId) this.endDaily();
    });
    this.clock.setInterval(() => {
      if (this.state.dailyStart && Date.now() - this.state.dailyStart > DAILY_MAX_MS) this.endDaily();
    }, 60_000);

    // Devolver: reverte a entrega (correcao de engano ou retrabalho pedido).
    this.onMessage("task:undeliver", (_c, msg: { id?: string }) => {
      if (!getFlags().gate) return;
      const t = this.state.tasks.get(String(msg?.id ?? ""));
      if (!t) return;
      this.resetDelivery(t);
      this.persistBoard();
    });

    // F4: motivo curto do "Travado" — pausa o relogio de atraso (o chip some). So vale em travado.
    this.onMessage("task:block", (_c, msg: { id?: string; reason?: string }) => {
      if (!getFlags().overdue) return;
      const t = this.state.tasks.get(String(msg?.id ?? ""));
      if (!t || t.col !== "travado") return;
      t.blockReason = String(msg?.reason ?? "").trim().slice(0, 120);
      this.persistBoard();
    });

    // arquiva todos os cards em "Feito" (somem do board, mas ficam no historico)
    this.onMessage("board:archiveDone", () => {
      const gateOn = getFlags().gate;
      let changed = false;
      this.state.tasks.forEach((t) => {
        if (t.col !== "feito" || t.archived) return;
        // entrega em escrow (entregue mas ainda nao verificada) NAO arquiva: ficaria orfa
        // (a UI do gate some no card arquivado), presa sem poder verificar nem devolver.
        if (gateOn && t.delivered && !t.verified) return;
        t.archived = true;
        changed = true;
      });
      if (changed) this.persistBoard();
    });

    // define a cor (hex) de um cliente; cor vazia remove o override (volta pra auto)
    this.onMessage("client:setColor", (_c, msg: { name?: string; color?: string }) => {
      const name = String(msg?.name ?? "").trim().slice(0, 60);
      if (!name) return;
      const color = String(msg?.color ?? "").trim().slice(0, 9);
      if (color) {
        this.state.clientColors.set(name, color);
        this.removedClients.delete(name);
      } else this.state.clientColors.delete(name);
      this.persistBoard();
    });

    // renomeia um cliente em TODOS os cards + no registro de cores
    this.onMessage("client:rename", (_c, msg: { from?: string; to?: string }) => {
      const from = String(msg?.from ?? "").trim();
      const to = String(msg?.to ?? "").trim().slice(0, 60);
      if (!from || !to || from === to) return;
      this.state.tasks.forEach((t) => {
        if (t.client === from) t.client = to;
      });
      this.renameInRules("client", from, to);
      const c = this.state.clientColors.get(from);
      if (c !== undefined) {
        this.state.clientColors.delete(from);
        this.state.clientColors.set(to, c);
        this.removedClients.delete(to);
      }
      this.persistBoard();
    });

    // define a cor (hex) de um membro do time; vazio remove (volta pra auto)
    this.onMessage("member:setColor", (_c, msg: { name?: string; color?: string }) => {
      const name = String(msg?.name ?? "").trim().slice(0, 60);
      if (!name) return;
      const color = String(msg?.color ?? "").trim().slice(0, 9);
      if (color) {
        this.state.memberColors.set(name, color);
        this.removedMembers.delete(name);
      } else this.state.memberColors.delete(name);
      this.persistBoard();
    });

    // renomeia um membro em TODOS os cards + no registro de cores
    this.onMessage("member:rename", (_c, msg: { from?: string; to?: string }) => {
      const from = String(msg?.from ?? "").trim();
      const to = String(msg?.to ?? "").trim().slice(0, 60);
      if (!from || !to || from === to) return;
      this.state.tasks.forEach((t) => {
        if (t.assignee === from) t.assignee = to;
      });
      this.renameInRules("assignee", from, to);
      const c = this.state.memberColors.get(from);
      if (c !== undefined) {
        this.state.memberColors.delete(from);
        this.state.memberColors.set(to, c);
        this.removedMembers.delete(to);
      }
      this.persistBoard();
    });

    this.onMessage("client:remove", (client, msg: RemoveMsg) => this.removeFromRegistry(client, "client", msg));
    this.onMessage("member:remove", (client, msg: RemoveMsg) => this.removeFromRegistry(client, "assignee", msg));

    // "stream" do board: marca/desmarca — quem estiver perto ve/edita junto.
    this.onMessage("board:stream", (client, msg: { on?: boolean }) => {
      const p = this.state.players.get(client.sessionId);
      if (p) p.streamingBoard = !!msg?.on;
    });

    // ---------- cofre de credenciais (Central de Senhas) ----------
    // TODOS exigem membro autenticado (memberId != ""). Convidado -> "vault:denied".
    // A senha NUNCA entra no schema/broadcast — a lista vai como EntryPub (sem senha) e a
    // senha de UM item so vai por client.send pro solicitante.

    // Lista (sem senhas): so pro solicitante autenticado.
    this.onMessage("vault:list", (client) => {
      if (!this.vaultAuth(client)) return;
      client.send("vault:list", { entries: this.vaultPub() });
    });

    // Revela a senha de UM item — so desse item, so pro solicitante.
    this.onMessage("vault:reveal", (client, msg: { id?: string }) => {
      if (!this.vaultAuth(client)) return;
      const id = String(msg?.id ?? "");
      const e = this.vaultEntries.find((v) => v.id === id);
      if (!e) return;
      logVault(this.vaultWho(client), "viu", e.client, e.service);
      client.send("vault:secret", { id: e.id, password: e.password });
    });

    // Cria (sem id) ou atualiza; carimba updatedAt/updatedBy; persiste; re-lista a todos logados.
    this.onMessage("vault:save", (client, msg: { entry?: Partial<VaultEntry> }) => {
      const mid = this.vaultAuth(client);
      if (!mid) return;
      const raw = msg?.entry;
      if (!raw || typeof raw !== "object") return; // payload malformado -> ignora
      const now = Date.now();
      const id = String(raw.id ?? "").trim();
      if (id) {
        // atualizar item existente
        const e = this.vaultEntries.find((v) => v.id === id);
        if (!e) return;
        e.group = this.vaultStr(raw.group, 40, e.group);
        e.client = this.vaultStr(raw.client, 120, e.client);
        e.service = this.vaultStr(raw.service, 120, e.service);
        e.username = this.vaultStr(raw.username, 200, e.username);
        // senha vazia = manter a atual (a EntryPub nao traz senha, entao editar sem digitar mantem)
        if (typeof raw.password === "string" && raw.password.length > 0) {
          e.password = raw.password.slice(0, 400);
        }
        e.url = this.vaultStr(raw.url, 400, e.url);
        e.notes = this.vaultStr(raw.notes, 2000, e.notes);
        e.updatedAt = now;
        e.updatedBy = mid;
        logVault(this.vaultWho(client), "alterou", e.client, e.service);
      } else {
        // criar novo item
        const e: VaultEntry = {
          id: `k${now.toString(36)}${(this.vaultSeq++).toString(36)}`,
          group: this.vaultStr(raw.group, 40, "ativo") || "ativo",
          client: this.vaultStr(raw.client, 120, ""),
          service: this.vaultStr(raw.service, 120, ""),
          username: this.vaultStr(raw.username, 200, ""),
          password: typeof raw.password === "string" ? raw.password.slice(0, 400) : "",
          url: this.vaultStr(raw.url, 400, ""),
          notes: this.vaultStr(raw.notes, 2000, ""),
          updatedAt: now,
          updatedBy: mid,
        };
        this.vaultEntries.push(e);
        logVault(this.vaultWho(client), "criou", e.client, e.service);
      }
      saveVault(this.vaultEntries);
      this.sendVaultListToAll();
    });

    // Remove; persiste; re-lista a todos logados.
    this.onMessage("vault:delete", (client, msg: { id?: string }) => {
      if (!this.vaultAuth(client)) return;
      const id = String(msg?.id ?? "");
      const i = this.vaultEntries.findIndex((v) => v.id === id);
      if (i < 0) return;
      const [gone] = this.vaultEntries.splice(i, 1);
      logVault(this.vaultWho(client), "apagou", gone.client, gone.service);
      saveVault(this.vaultEntries);
      this.sendVaultListToAll();
    });

    // Importa de markdown: MESCLA (nao apaga os existentes); persiste; avisa a contagem + re-lista.
    this.onMessage("vault:import", (client, msg: { text?: string }) => {
      const mid = this.vaultAuth(client);
      if (!mid) return;
      const text = String(msg?.text ?? "");
      const parsed = parseVaultMarkdown(text);
      for (const e of parsed) {
        e.updatedBy = mid; // carimba quem importou
        this.vaultEntries.push(e);
      }
      if (parsed.length > 0) {
        logVault(this.vaultWho(client), "importou", `${parsed.length} itens`, "");
        saveVault(this.vaultEntries);
        this.sendVaultListToAll();
      }
      client.send("vault:imported", { count: parsed.length });
    });

    // Registro de quem abriu/mexeu em cada senha (só o aprovador vê).
    this.onMessage("vault:log", (client) => {
      if (this.approves(client)) client.send("vault:log", { log: readVaultLog() });
    });

    // ---------- liberação de membros (só o aprovador) ----------
    this.onMessage("access:list", (client) => {
      if (this.approves(client)) client.send("access:list", { list: listAccess() });
    });
    this.onMessage("access:set", (client, msg: { memberId?: string; access?: string }) => {
      if (!this.approves(client)) return;
      const id = String(msg?.memberId ?? "");
      const access = String(msg?.access ?? "") as Access;
      if (!["ok", "pending", "blocked"].includes(access) || !setAccess(id, access)) return;
      this.applyAccess(id);
      for (const c of this.clients) if (this.approves(c)) c.send("access:list", { list: listAccess() });
    });

    // ---------- F8 (V2): transcrição de reuniões (ata + tarefas automáticas) ----------
    // O navegador transcreve (Web Speech, SÓ TEXTO sai de lá) e manda meeting:say; o
    // servidor mantém a sessão por zona e, ao fechar, gera a ata via Haiku.
    if (getFlags().meetingScribe) {
      this.onMessage("meeting:say", (client, msg: { text?: string }) => {
        if (!getFlags().meetingScribe) return;
        const p = this.state.players.get(client.sessionId);
        if (!p || !p.memberId) return; // só membro LOGADO alimenta a ata
        const now = Date.now();
        if (now - (this.scribeSayAt.get(client.sessionId) ?? 0) < 700) return; // anti-flood
        this.scribeSayAt.set(client.sessionId, now);
        const text = String(msg?.text ?? "").trim().slice(0, 500);
        if (!text) return;
        const zone = zoneAt(p.x, p.y);
        if (zone < 0) return; // fora de sala de reunião: nunca transcreve
        this.scribe.say(zone, p.name || p.memberId, text, now);
      });
      this.clock.setInterval(() => this.scribeTick(), 1000);
      // Recuperação AUTOMÁTICA: o caso comum de ata falha é a sessão fechar durante um
      // redeploy (a IA cai junto com a rede do container). Na volta, a IA está de pé —
      // então varremos as pendências e resumimos sozinhos. O botão manual continua
      // existindo como rede (IA fora por mais tempo, falha de escrita etc).
      this.clock.setTimeout(() => void this.retryPendingAtas(), 20_000);
    }

    // Painel "📋 Atas": lista as atas gravadas (só membro logado; transcript BRUTO
    // nunca sai — só o resumo estruturado).
    this.onMessage("atas:list", (client) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || !p.memberId) {
        client.send("atas:list", { atas: [] });
        return;
      }
      this.sendAtasList(client);
    });

    // Retry de ata com resumo falho (ex.: fechou durante um redeploy): re-roda o
    // resumo sobre o transcript preservado, cria as tarefas e atualiza o log.
    this.onMessage("atas:retry", (client, msg: { startedAt?: number; zone?: number }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || !p.memberId) return;
      // concorrência: NUNCA descartar em silêncio — o cliente já desabilitou o botão
      // esperando resposta. Entra na fila de espera e recebe a lista quando terminar.
      if (this.scribeRetrying) {
        this.scribeRetryWaiters.add(client);
        client.send("atas:busy", { reason: "já há um resumo sendo gerado — aguarde alguns segundos" });
        return;
      }
      const startedAt = Number(msg?.startedAt ?? 0);
      const zone = Number(msg?.zone ?? -1);
      const raw = readMeetingRaw(startedAt, zone);
      if (!raw) {
        this.sendAtasList(client); // nada pra re-tentar (ou já foi resumida) — só atualiza
        return;
      }
      this.scribeRetrying = true;
      this.scribeRetryWaiters.add(client);
      void (async () => {
        try {
          await this.runAtaRetry(raw, startedAt, zone);
        } finally {
          this.scribeRetrying = false;
          // sucesso ou falha, TODO mundo que pediu re-renderiza o estado real
          for (const c of this.scribeRetryWaiters) {
            try {
              this.sendAtasList(c);
            } catch {
              /* cliente saiu no meio */
            }
          }
          this.scribeRetryWaiters.clear();
        }
      })();
    });

    // ---------- F7 (V2): emoji flutuante ----------
    // Whitelist + rate limit por cliente; broadcast pra todos renderizarem em cima do autor.
    this.onMessage("emote", (client, msg: { e?: string }) => {
      if (!getFlags().emotes) return;
      const e = String(msg?.e ?? "");
      if (!EMOTES.has(e)) return;
      const now = Date.now();
      if (now - (this.emoteAt.get(client.sessionId) ?? 0) < 750) return; // anti-spam
      this.emoteAt.set(client.sessionId, now);
      this.broadcast("emote", { sid: client.sessionId, e });
    });

    // ---------- laser e caneta na tela compartilhada ----------
    // Só repassa (nada fica guardado): vai pra quem apresenta e pra quem está na conversa
    // com quem apresenta, que é quem vê a tela.
    this.onMessage("draw", (client, msg: { share?: string; k?: string; s?: number; pts?: unknown }) => {
      const share = String(msg?.share ?? "");
      const owner = this.state.players.get(share);
      const me = this.state.players.get(client.sessionId);
      if (!owner || !me || !DRAW_KINDS.has(String(msg?.k)) || !inReach(me, owner)) return;
      const pts = Array.isArray(msg.pts) ? msg.pts.slice(0, 256) : [];
      if (pts.length % 2 || pts.some((n) => !Number.isInteger(n) || n < 0 || n > 10_000)) return;
      const now = Date.now();
      let r = this.drawRate.get(client.sessionId);
      if (!r || now - r.since > 1000) this.drawRate.set(client.sessionId, (r = { since: now, n: 0 }));
      if (++r.n > DRAW_PER_SECOND) return;
      const out = { by: client.sessionId, share, k: msg.k, s: Math.trunc(Number(msg.s)) || 0, pts };
      for (const c of this.clients) {
        const p = c === client ? undefined : this.state.players.get(c.sessionId);
        if (p && inReach(p, owner)) c.send("draw", out);
      }
    });

    // ---------- F1: motor de audibilidade (fix definitivo do vazamento de voz) ----------
    // O servidor (dono das posições) decide quem RECEBE áudio de quem e força as
    // assinaturas no LiveKit. AUDIO_AUTH=0 desliga (volta ao fade-só-cliente).

    // Nonce do /token (hardening): o cliente pede e recebe um nonce atado à PRÓPRIA
    // sessão — identidade no LiveKit deixa de ser escolhida pelo cliente. SEMPRE
    // registrado (a voz existe mesmo com AUDIO_AUTH=0).
    this.onMessage("voice:nonce?", (client) => {
      client.send("voice:nonce", { nonce: issueVoiceNonce(client.sessionId) });
    });

    if (getFlags().audioAuth && this.lkSubs.ready()) {
      // cliente avisa que (re)entrou na voz / publicou track -> ressincroniza JÁ.
      // Throttle por sessão (anti-flood da API) + purge do lado OUVINTE: após um
      // full-reconnect do LiveKit o autoSubscribe re-assina tudo, mas o appliedSubs
      // ainda dizia "false" — sem purgar, o motor nunca re-desassinaria (review V2).
      this.onMessage("voice:ready", (client) => {
        // throttle com COALESCING (não descarta): o fluxo normal do botão manda 2
        // voice:ready em ~200ms (connect + setMicEnabled) — o segundo é agendado pro
        // fim da janela em vez de engolido (review final).
        const sid = client.sessionId;
        const now = Date.now();
        if (now - (this.voiceReadyAt.get(sid) ?? 0) < 1000) {
          if (!this.voiceReadyPending.has(sid)) {
            this.voiceReadyPending.add(sid);
            this.clock.setTimeout(() => {
              this.voiceReadyPending.delete(sid);
              this.voiceReadyBody(sid);
            }, 1100);
          }
          return;
        }
        this.voiceReadyBody(sid);
      });
      this.clock.setInterval(() => this.audTick(), 300);
      this.clock.setInterval(() => void this.refreshLkSids(), 4000);
      void this.lkSubs.smoke().then((ok) => {
        console.log(
          ok
            ? "[audibility] RoomService OK — assinaturas server-side ATIVAS"
            : "[audibility] RoomService INDISPONÍVEL — degradando pro fade do cliente (verificar LIVEKIT_URL/keys)",
        );
      });
    } else {
      // sem flag/keys, o handler precisa existir mesmo assim (cliente manda sempre)
      this.onMessage("voice:ready", () => {});
      if (!getFlags().audioAuth) console.log("[audibility] AUDIO_AUTH=0 — motor desligado");
    }

    console.log("[OfficeRoom] sala criada");
  }

  // ---------- F8: transcrição — ciclo de sessões e geração da ata ----------

  /**
   * A cada 1s: conta MEMBROS por zona (convidado não alimenta a ata, então também não
   * abre nem prende sessão — senão um visitante AFK travava a reunião pra sempre),
   * abre/fecha sessões; sessão fechada vira ata.
   */
  private scribeTick(): void {
    const counts = new Map<number, number>();
    this.state.players.forEach((p) => {
      if (!p.memberId) return; // só membro logado conta pro ciclo da sessão
      const z = zoneAt(p.x, p.y);
      if (z >= 0) counts.set(z, (counts.get(z) ?? 0) + 1);
    });
    for (const s of this.scribe.tick(counts, Date.now())) void this.finishMeeting(s);
    // Estado REAL da gravação -> cliente. Sem isso o badge dizia "🔴 transcrevendo"
    // mesmo com 1 membro sozinho (ou só com convidados), quando a sessão nem existe
    // e TODA fala era descartada — a ata nunca sairia e ninguém saberia.
    const rec: number[] = [];
    for (let z = 0; z < 3; z++) if (this.scribe.isOpen(z)) rec.push(z);
    const sig = rec.join(",");
    if (sig !== this.scribeRecSig) {
      this.scribeRecSig = sig;
      this.broadcast("meeting:rec", { zones: rec });
    }
  }

  /** Fecha a reunião: resume via Haiku, cria card-ata + tarefas 🤖 e avisa o time. */
  private async finishMeeting(s: MeetingSession): Promise<void> {
    const words = s.utterances.reduce((n, u) => n + u.text.split(/\s+/).length, 0);
    if (words < 30) return; // conversa curta/ruído — sem ata
    // listas registradas: o modelo só pode apontar responsável/cliente que EXISTE
    const knownMembers: string[] = [];
    this.state.memberColors.forEach((_c, nome) => knownMembers.push(nome));
    const knownClients: string[] = [];
    this.state.clientColors.forEach((_c, nome) => knownClients.push(nome));
    const ata = await summarizeMeeting(s.utterances, knownMembers, knownClients);
    if (!ata) {
      // IA fora/timeout: NUNCA descarta o transcript — grava o bruto no log pra
      // recuperar depois (e avisa no log do servidor).
      appendMeetingLog({
        startedAt: s.startedAt,
        endedAt: Date.now(),
        zone: s.zone,
        speakers: [...s.speakers],
        utterances: s.utterances.length,
        ata: null,
        raw: s.utterances,
      });
      console.warn("[scribe] resumo falhou — transcript bruto preservado em meetings.json");
      return;
    }
    if (!ata.resumo) return; // a IA disse "não era reunião de trabalho" — sem ata mesmo
    this.createAtaTasks(ata, s.startedAt);
    if (ata.tarefas.length) this.persistBoard();
    appendMeetingLog({
      startedAt: s.startedAt,
      endedAt: Date.now(),
      zone: s.zone,
      speakers: [...s.speakers],
      utterances: s.utterances.length,
      ata,
    });
    this.broadcast("meeting:ata", { tarefas: ata.tarefas.length });
    console.log(`[scribe] ata criada (${s.utterances.length} falas -> ${ata.tarefas.length} tarefas)`);
  }

  /**
   * Varre o log por atas com resumo pendente e re-tenta (uma de cada vez, as mais
   * recentes primeiro, no máx. 3 por boot). Roda ~20s depois do boot pra não competir
   * com a subida. Silencioso: se a IA ainda estiver fora, o botão manual segue lá.
   */
  private async retryPendingAtas(): Promise<void> {
    if (this.disposed || !getFlags().meetingScribe) return;
    const pend = readMeetingLog(50)
      .filter((m) => m.ata === null && Array.isArray(m.raw) && m.raw.length > 0)
      .slice(0, 3);
    if (!pend.length) return;
    console.log(`[scribe] ${pend.length} ata(s) pendente(s) — re-tentando automaticamente`);
    for (const m of pend) {
      if (this.disposed) return;
      if (this.scribeRetrying) return; // alguém clicou no botão no meio: deixa pra ele
      const raw = readMeetingRaw(m.startedAt, m.zone);
      if (!raw) continue; // já resumida por outro caminho
      this.scribeRetrying = true;
      try {
        await this.runAtaRetry(raw, m.startedAt, m.zone);
      } finally {
        this.scribeRetrying = false;
      }
    }
  }

  /**
   * Re-tentativa do resumo de uma ata falha. Regras (todas vindas do code review):
   * - resumo VAZIO ("não era reunião de trabalho") NÃO grava nada: preserva
   *   ata:null + transcript bruto (senão o retry destruía o dado que ele existe pra salvar);
   * - a gravação do log é o PONTO DE COMMIT: tarefas só nascem se o log foi gravado
   *   (senão um segundo clique duplicaria as tarefas 🤖 no quadro);
   * - sala descartada durante o await (F5 do último membro / redeploy): aborta ANTES
   *   de gravar — o estado morto não pode sobrescrever o board de uma sala nova, e o
   *   raw continua lá pra re-tentar depois.
   */
  private async runAtaRetry(raw: Utterance[], startedAt: number, zone: number): Promise<void> {
    const knownMembers: string[] = [];
    this.state.memberColors.forEach((_c, nome) => knownMembers.push(nome));
    const knownClients: string[] = [];
    this.state.clientColors.forEach((_c, nome) => knownClients.push(nome));
    const ata = await summarizeMeeting(raw, knownMembers, knownClients);
    if (this.disposed) {
      console.warn("[scribe] retry abandonado — sala descartada durante o resumo (transcript preservado)");
      return;
    }
    if (!ata) {
      console.warn("[scribe] re-tentativa do resumo falhou de novo (transcript preservado)");
      return;
    }
    if (!ata.resumo) {
      // mesma semântica do finishMeeting: sem resumo, nada é gravado
      console.warn("[scribe] re-tentativa: IA classificou como 'não foi reunião de trabalho' — nada gravado");
      return;
    }
    if (!updateMeetingLogAta(startedAt, zone, ata)) {
      console.error("[scribe] resumo OK mas gravação do log falhou — tarefas NÃO criadas (retry segue disponível)");
      return;
    }
    if (ata.tarefas.length) {
      this.createAtaTasks(ata, startedAt);
      this.persistBoard();
      this.broadcast("meeting:ata", { tarefas: ata.tarefas.length });
    }
    console.log(`[scribe] re-tentativa OK (${ata.tarefas.length} tarefas)`);
  }

  /** Manda a lista de atas (sem transcript bruto) pro cliente. */
  private sendAtasList(client: Client): void {
    const atas = readMeetingLog(50).map((m) => ({
      startedAt: m.startedAt,
      endedAt: m.endedAt,
      zone: m.zone,
      speakers: m.speakers,
      utterances: m.utterances,
      ata: m.ata, // null = resumo falhou (o bruto fica só no servidor; retry disponível)
    }));
    client.send("atas:list", { atas });
  }

  /**
   * Materializa as tarefas 🤖 de uma ata no quadro. Responsável/cliente APENAS se o
   * nome bate com um REGISTRADO (normId) — a IA nunca cria nome novo. `meetingStartMs`
   * carimba a data da REUNIÃO na descrição (no retry, não é "agora").
   */
  private createAtaTasks(ata: Ata, meetingStartMs: number): void {
    const quando = new Date(meetingStartMs);
    const dd = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit" }).format(quando);
    const hh = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" }).format(quando);
    const knownM = new Map<string, string>();
    this.state.memberColors.forEach((_c, nome) => knownM.set(normId(nome), nome));
    const knownC = new Map<string, string>();
    this.state.clientColors.forEach((_c, nome) => knownC.set(normId(nome), nome));
    for (const t of ata.tarefas) {
      const assignee = knownM.get(normId(t.responsavel)) ?? "";
      const cliente = knownC.get(normId(t.cliente)) ?? ""; // sem menção -> SEM cliente
      this.createScribeTask(
        `🤖 ${t.titulo}`,
        `Criada automaticamente pela ata da reunião de ${dd} ${hh}. Confere e ajusta o que precisar.`,
        assignee,
        t.due,
        cliente,
      );
    }
  }

  /**
   * Cria uma TAREFA vinda da ata (coluna A Fazer, fim da coluna). Cliente/responsável
   * já vêm validados contra os registrados (vazio = sem cliente/sem responsável).
   */
  private createScribeTask(title: string, desc: string, assignee: string, due: string, client = ""): void {
    const t = new Task();
    t.id = `t${Date.now().toString(36)}${(this.taskSeq++).toString(36)}`;
    t.title = title.slice(0, 200);
    t.desc = desc.slice(0, 4000);
    t.assignee = assignee.slice(0, 60);
    t.client = client.slice(0, 60);
    t.due = due.slice(0, 10);
    t.createdAt = Date.now();
    this.markColumn(t, "afazer");
    t.col = "afazer";
    let maxOrder = -1;
    this.state.tasks.forEach((x) => {
      if (x.col === "afazer" && x.order > maxOrder) maxOrder = x.order;
    });
    t.order = maxOrder + 1;
    this.state.tasks.set(t.id, t);
  }

  // ---------- F1: audibilidade — tick, eventos de proximidade e reconciliação ----------

  /** Corpo do voice:ready: purga o lado OUVINTE do cache aplicado + ressincroniza. */
  private voiceReadyBody(sid: string): void {
    this.voiceReadyAt.set(sid, Date.now());
    const prefix = `${sid}>`;
    for (const key of [...this.appliedSubs.keys()]) {
      if (key.startsWith(prefix)) this.appliedSubs.delete(key);
    }
    void this.refreshLkSids();
  }

  /** Recomputa pares audíveis (300ms) e dispara eventos + reconciliação de assinaturas. */
  private audTick(): void {
    const players: AudPoint[] = [];
    this.state.players.forEach((p, sid) => players.push({ id: sid, x: p.x, y: p.y }));
    this.aud.tick(players); // raio largo: só alimenta as ASSINATURAS (reconcile abaixo)
    // raio CURTO: gera os avisos sonoros (o ding toca perto de verdade — 2,5/3 tiles)
    const chime = this.chimeAud.tick(players);
    if (chime.enters.length || chime.leaves.length) {
      // O(pares) em vez de O(pares×clients): índice de clients uma vez por tick
      const bySid = new Map<string, Client>();
      for (const c of this.clients) bySid.set(c.sessionId, c);
      for (const { a, b } of chime.enters) this.sendProx(bySid, a, b, true);
      for (const { a, b } of chime.leaves) this.sendProx(bySid, a, b, false);
    }
    // reconcilia SEMPRE (barato em memória; API só nos diffs) — applies que falharam
    // re-tentam em 300ms em vez de esperar o refresh de 4s.
    this.reconcileSubs();
  }

  /**
   * Avisa um par que entrou/saiu do alcance de voz (F2). Cada lado só recebe o aviso
   * se o OUTRO publica áudio — o som significa "você agora OUVE (ou deixou de ouvir)
   * alguém", nunca "um avatar sem voz passou perto".
   */
  private sendProx(bySid: Map<string, Client>, a: string, b: string, entered: boolean): void {
    const evt = entered ? "prox:enter" : "prox:leave";
    const inVoice = (id: string) => (this.lkSids.get(id)?.sids.length ?? 0) > 0;
    if (inVoice(b)) bySid.get(a)?.send(evt, { sid: b, name: this.state.players.get(b)?.name ?? "" });
    if (inVoice(a)) bySid.get(b)?.send(evt, { sid: a, name: this.state.players.get(a)?.name ?? "" });
  }

  /**
   * Atualiza o cache identity->SIDs de áudio a partir do LiveKit e invalida o estado
   * aplicado de quem publicou/despublicou track. Roda a cada 4s e no voice:ready —
   * o sistema é AUTO-CURATIVO: qualquer dessincronização dura no máximo um ciclo.
   */
  private async refreshLkSids(): Promise<void> {
    if (!getFlags().audioAuth) return;
    // single-flight com coalescing: refreshes sobrepostos (timer 4s + voice:ready em
    // rajada) não disparam requests paralelos nem terminam fora de ordem — o pedido
    // que chegar durante o voo vira UMA rodada extra ao final (review V2).
    if (this.lkRefreshing) {
      this.lkDirty = true;
      return;
    }
    this.lkRefreshing = true;
    try {
      do {
        this.lkDirty = false;
        const map = await this.lkSubs.audioSidsByIdentity();
        if (!map) break; // falha de TRANSPORTE: mantém o estado atual; próximo ciclo tenta
        for (const [id, cur] of map) {
          const prev = this.lkSids.get(id);
          if (!prev || prev.sig !== cur.sig) {
            // publisher mudou as tracks -> força re-aplicar tudo que envolve ele como speaker
            for (const key of [...this.appliedSubs.keys()]) {
              if (key.endsWith(`>${id}`)) this.appliedSubs.delete(key);
            }
          }
        }
        for (const id of [...this.lkSids.keys()]) {
          if (!map.has(id)) {
            for (const key of [...this.appliedSubs.keys()]) {
              if (key.startsWith(`${id}>`) || key.endsWith(`>${id}`)) this.appliedSubs.delete(key);
            }
          }
        }
        // transição de VOZ (ligou/desligou o mic): quem já está no alcance recebe o
        // chime agora — antes só transição de PROXIMIDADE gerava evento (review final).
        const voiceChanged: Array<{ id: string; on: boolean }> = [];
        for (const id of new Set([...this.lkSids.keys(), ...map.keys()])) {
          const was = (this.lkSids.get(id)?.sids.length ?? 0) > 0;
          const is = (map.get(id)?.sids.length ?? 0) > 0;
          if (was !== is) voiceChanged.push({ id, on: is });
        }
        this.lkSids = map;
        for (const { id, on } of voiceChanged) {
          const name = this.state.players.get(id)?.name ?? "";
          for (const c of this.clients) {
            // aviso só pra quem está no raio CURTO (o mesmo do ding de proximidade)
            if (c.sessionId !== id && this.chimeAud.isAudible(id, c.sessionId)) {
              c.send(on ? "prox:enter" : "prox:leave", { sid: id, name });
            }
          }
        }
        this.reconcileSubs();
      } while (this.lkDirty);
    } finally {
      this.lkRefreshing = false;
    }
  }

  /**
   * Reconciliação declarativa: pra cada par (listener, speaker) presente no LiveKit,
   * aplica no LiveKit o estado desejado pelo motor SE ainda não foi aplicado.
   * Chamadas idempotentes; falha fica sem registrar e re-tenta no próximo ciclo.
   */
  private reconcileSubs(): void {
    if (!getFlags().audioAuth || this.lkSids.size < 2) return;
    for (const [listener] of this.lkSids) {
      for (const [speaker, audio] of this.lkSids) {
        if (listener === speaker || audio.sids.length === 0) continue;
        const desired = this.aud.isAudible(listener, speaker);
        const key = `${listener}>${speaker}`;
        if (this.appliedSubs.get(key) === desired) continue;
        this.launchApply(key, listener, speaker, desired);
      }
    }
  }

  /**
   * Aplica UMA mudança de assinatura por par de cada vez (single-flight). Se o desejo
   * flipar enquanto uma chamada está em voo, só a INTENÇÃO MAIS NOVA é aplicada ao
   * final — nunca duas chamadas opostas em paralelo chegando fora de ordem no LiveKit
   * (review V2). Falha não grava estado e re-tenta no próximo tick (sem hot-loop).
   */
  private launchApply(key: string, listener: string, speaker: string, desired: boolean): void {
    const flight = this.subFlight.get(key);
    if (flight) {
      flight.next = desired; // já tem chamada em voo: só atualiza a intenção
      return;
    }
    const audio = this.lkSids.get(speaker);
    const sids = audio?.sids ?? [];
    if (sids.length === 0) return;
    const sigAtLaunch = audio!.sig; // guarda: se o speaker republicar durante o voo...
    this.subFlight.set(key, {});
    void this.lkSubs.apply(listener, sids, desired).then((ok) => {
      const f = this.subFlight.get(key);
      this.subFlight.delete(key);
      if (!ok) return; // re-tentado pelo reconcile do próximo tick (300ms)
      // ...NÃO gravamos estado aplicado sobre SIDs que já não existem — o reconcile
      // re-aplica com os novos (review final).
      if ((this.lkSids.get(speaker)?.sig ?? "") === sigAtLaunch) {
        this.appliedSubs.set(key, desired);
      }
      // intenção mais nova durante o voo? (ou o motor já mudou de ideia) -> encadeia
      const cur = this.aud.isAudible(listener, speaker);
      const next = f?.next !== undefined ? f.next : cur;
      if (next !== desired && this.lkSids.has(listener) && this.lkSids.has(speaker)) {
        this.launchApply(key, listener, speaker, next);
      }
    });
  }

  /** Posição de fim de coluna. */
  private nextOrder(col: string): number {
    let max = -1;
    this.state.tasks.forEach((x) => {
      if (x.col === col && x.order > max) max = x.order;
    });
    return max + 1;
  }

  /** Carimba a entrega; fica aguardando verificação (IA em drive/print, aprovação em "none"). */
  private markDelivered(client: Client, t: Task, format: string, proof: string, note: string) {
    const p = this.state.players.get(client.sessionId);
    t.delivered = true;
    t.deliveredAt = Date.now(); // carimbo autoritativo do servidor
    t.deliveredBy = (p?.memberId || p?.name || "").slice(0, 60);
    t.deliveryFormat = format;
    t.proof = proof;
    t.deliverNote = note;
    t.verified = false;
    t.aiScore = -1;
    t.aiNote = "";
  }

  /**
   * Entrega "sem comprovação" só pode ser aprovada pelo aprovador (env GAMIF_APPROVER); sem
   * aprovador definido, por qualquer um. Drive/print podem ser verificadas por qualquer um.
   */
  private canSignOff(client: Client, t: Task): boolean {
    const approver = normId(process.env.GAMIF_APPROVER || "");
    if (t.deliveryFormat !== "none" || !approver) return true;
    return this.state.players.get(client.sessionId)?.memberId === approver;
  }

  private signOff(client: Client, t: Task) {
    const p = this.state.players.get(client.sessionId);
    t.verified = true;
    t.verifiedBy = (p?.memberId || p?.name || "").slice(0, 60);
    t.verifiedAt = Date.now();
    this.creditIfVerified(t); // F6: libera o escrow -> credita PE (idempotente)
  }

  /** Cria um card (padrão: fim de "A fazer") e registra cliente e responsável nas listas. */
  private addTask(d: NewTask & { recurId?: string }): Task {
    const t = new Task();
    const col = d.col ?? "afazer";
    t.id = `t${Date.now().toString(36)}${(this.taskSeq++).toString(36)}`;
    t.title = String(d.title ?? "").slice(0, 200);
    t.desc = String(d.desc ?? "").slice(0, 4000);
    t.assignee = String(d.assignee ?? "").trim().slice(0, 60);
    t.client = String(d.client ?? "").trim().slice(0, 60);
    t.due = String(d.due ?? "").slice(0, 10);
    t.recurId = d.recurId ?? "";
    t.createdAt = Date.now();
    t.order = this.nextOrder(col);
    this.markColumn(t, col); // carimba caso ja nasca em "fazendo"/"feito"
    t.col = col;
    this.state.tasks.set(t.id, t);
    this.register(this.state.clientColors, t.client);
    this.register(this.state.memberColors, t.assignee);
    return t;
  }

  /** Avisa quem está online e recebeu tarefa de outra pessoa. Na daily, não: todos estão vendo. */
  private notifyAssigned(by: Client, tasks: Task[]) {
    if (this.state.dailyStart) return;
    const from = this.state.players.get(by.sessionId);
    for (const c of this.clients) {
      const me = this.state.players.get(c.sessionId)?.memberId;
      if (!me || me === from?.memberId) continue;
      const mine = tasks.filter((t) => normId(t.assignee) === me && t.col !== "feito");
      if (mine.length) c.send("task:assigned", { by: from?.name ?? "", title: mine[0].title, n: mine.length });
    }
  }

  /** Modelos e repetições valem pro time todo: convidado sem PIN não mexe. */
  private canEditPlan(client: Client): boolean {
    if (this.state.players.get(client.sessionId)?.memberId) return true;
    client.send("board:error", { reason: "Só quem entrou com nome e PIN pode mexer em modelos e repetições." });
    return false;
  }

  /** Liga, troca ou desliga ("") a repetição de um card. Este card vale como a vez atual. */
  private setRepeat(client: Client, t: Task, repeat: string) {
    const rule = this.recurring.find((r) => r.id === t.recurId);
    if (repeat === (rule?.repeat ?? "") || (repeat && !validRepeat(repeat)) || !this.canEditPlan(client)) return;
    const today = todayBR();
    const lastRun = t.due > today ? t.due : today;
    if (!repeat) {
      this.recurring = this.recurring.filter((r) => r !== rule);
      t.recurId = "";
    } else if (rule) {
      rule.repeat = repeat;
      rule.lastRun = lastRun;
    } else if (this.recurring.length < MAX_RECURRING) {
      const { title, desc, assignee } = t;
      t.recurId = `r${Date.now().toString(36)}${(this.taskSeq++).toString(36)}`;
      this.recurring.push({ id: t.recurId, title, desc, assignee, client: t.client, repeat, lastRun, paused: false });
    }
    this.sendPlan();
  }

  private renameInRules(field: "client" | "assignee", from: string, to: string) {
    const hit = this.recurring.filter((r) => r[field] === from);
    for (const r of hit) r[field] = to;
    if (hit.length) this.sendPlan();
  }

  /**
   * Cria as tarefas das repetições que caíram e ainda não foram atendidas. Se a anterior da mesma
   * regra segue aberta, não empilha outra. true = mudou algo (quem chama persiste).
   */
  private runRecurring(): boolean {
    const today = todayBR();
    let changed = false;
    for (const r of this.recurring) {
      const at = pendingRun(r, today);
      if (!at) continue;
      r.lastRun = at;
      changed = true;
      let open = false;
      this.state.tasks.forEach((t) => {
        if (t.recurId === r.id && !t.archived && t.col !== "feito") open = true;
      });
      if (open) continue;
      const due = isBusinessDay(today) || at === today ? today : addBusinessDays(today, 1);
      this.addTask({ title: r.title, desc: r.desc, assignee: r.assignee, client: r.client, due, recurId: r.id });
    }
    return changed;
  }

  /** Modelos e repetições pra quem pediu, ou pra todos quando algo muda. */
  private sendPlan(only?: Client) {
    const plan = { templates: this.templates, recurring: this.recurring };
    if (only) only.send("plan", plan);
    else this.broadcast("plan", plan);
  }

  private endDaily() {
    if (!this.state.dailyStart) return;
    this.lastDailyAt = this.state.dailyStart;
    this.state.dailyStart = 0;
    this.state.dailyWho = "";
    this.state.dailyAt = 0;
    this.persistBoard();
  }

  /** Garante que `name` esteja no registro de cores (cor automatica se ausente). */
  private register(map: MapSchema<string>, name: string) {
    if (!name) return;
    if (!map.has(name)) map.set(name, autoHex(name));
    // voltou a ser usado num card: deixa de contar como removido
    (map === this.state.clientColors ? this.removedClients : this.removedMembers).delete(name);
  }

  /**
   * Tira um cliente/membro das listas do gestor. `moveTo` decide as tarefas ABERTAS dele:
   * ausente = ficam como estao; "" = ficam sem; nome = passam pra ele. Feitas e arquivadas
   * nunca mudam (historico e pontuacao). Nao mexe no login nem no progresso da pessoa.
   */
  private removeFromRegistry(client: Client, field: "client" | "assignee", msg: RemoveMsg) {
    if (!this.state.players.get(client.sessionId)?.memberId) {
      client.send("board:error", { reason: "Só quem entrou com nome e PIN pode remover." });
      return;
    }
    const map = field === "client" ? this.state.clientColors : this.state.memberColors;
    const name = String(msg?.name ?? "");
    if (!map.has(name)) return;
    if (typeof msg.moveTo === "string") {
      const to = msg.moveTo;
      if (to === name || (to && !map.has(to))) {
        client.send("board:error", { reason: `"${to}" não está mais na lista. Escolha outro.` });
        return;
      }
      this.state.tasks.forEach((t) => {
        if (t[field] === name && !t.archived && t.col !== "feito") t[field] = to;
      });
    }
    // repetição não pode continuar criando tarefa pra quem saiu da lista (e trazer o nome de volta)
    this.renameInRules(field, name, typeof msg.moveTo === "string" ? msg.moveTo : "");
    map.delete(name);
    (field === "client" ? this.removedClients : this.removedMembers).add(name);
    this.persistBoard();
  }

  /** Congela o prazo (committedDue, ms = fim do dia da entrega) na 1a vez — anti "empurrar prazo". */
  private freezeCommittedDue(t: Task) {
    if (t.committedDue !== 0 || !t.due) return;
    const ms = endOfDayBR(t.due);
    if (Number.isFinite(ms)) t.committedDue = ms;
  }

  /**
   * Carimba transicoes de coluna (base da gamificacao). Chamar ANTES de sobrescrever t.col,
   * pelos DOIS caminhos que mudam coluna (task:move no drag e task:update pelo modal).
   * - ao iniciar ("fazendo"): congela committedDue (prazo comprometido).
   * - 1a vez em "feito": carimba completedAt do SERVIDOR (autoritativo).
   */
  private markColumn(t: Task, newCol: string) {
    if (newCol === t.col) return;
    // Sair de "feito" pra trás = retrabalho: o ciclo recomeça, então zera o estado de entrega.
    // Senão o card volta com o selo "Verificado" e a prova antiga sem reentrega (escrow furado).
    if (t.col === "feito" && newCol !== "feito") this.resetDelivery(t);
    // F4 — pausa REAL do relógio: acumula o tempo parado em "Travado" pra ESTENDER o prazo.
    if (newCol === "travado") {
      t.blockedAt = Date.now(); // começou a pausar
    } else if (t.col === "travado") {
      if (t.blockedAt > 0) t.blockedMs += Date.now() - t.blockedAt; // destravou: soma o tempo parado
      t.blockedAt = 0;
      t.blockReason = ""; // destravou: limpa o motivo
    }
    // congela o prazo ao INICIAR ("fazendo") OU ao concluir direto ("feito") — arrastar
    // afazer/backlog direto pra feito não passava por "fazendo" e fugia do -40% de atraso.
    if (newCol === "fazendo" || newCol === "feito") this.freezeCommittedDue(t);
    if (newCol === "feito" && t.completedAt === 0) t.completedAt = Date.now();
  }

  /** Zera todo o estado de entrega/escrow de um card (retrabalho ou "Devolver"). */
  private resetDelivery(t: Task) {
    // F6: se já creditou PE, estorna SEMPRE que houver crédito (escrow revogado) ANTES de limpar.
    // NÃO gate no flag progression nem exige awardedTo: se o estorno é pulado mas os campos são
    // zerados, o PE fica órfão no membro E o card volta elegível a novo crédito (dobro). Fallback
    // pro assignee cobre dados migrados (creditados antes de awardedTo existir). clawbackPE é
    // no-op quando não há registro daquele membro, então é seguro chamar incondicionalmente.
    if (t.scoreAwarded > 0) {
      const who = t.awardedTo || normId(t.assignee);
      if (who) this.sendProgressTo(who, clawbackPE(who, t.scoreAwarded, t.awardedWeek));
    }
    t.scoreAwarded = 0;
    t.awardedTo = "";
    t.awardedWeek = "";
    t.delivered = false;
    t.verified = false;
    t.proof = "";
    t.deliverNote = "";
    t.deliveredBy = "";
    t.deliveredAt = 0;
    t.verifiedBy = "";
    t.verifiedAt = 0;
    t.aiScore = -1;
    t.aiNote = "";
  }

  /** F6 — PE creditado: Tamanho × PesoCliente × FatorPrazo. (FatorRetrabalho vem do clawback.) */
  private computePE(t: Task): number {
    const base = SIZE_PE[t.size] ?? SIZE_PE.M; // default M se o tamanho não foi setado
    const peso = (t.clientWeight || 100) / 100; // 70→0.7, 100→1.0, 150→1.5
    // FatorPrazo: quando FICOU PRONTA (entrou em "Feito"), não quando alguém clicou em "Entregar"
    // — quem clica costuma ser quem conduz a daily, às vezes dias depois. Conta contra o `due`
    // atual com folga até a daily do próximo dia útil (onTimeLimit) + o tempo parado em "Travado".
    const pronta = t.completedAt || t.deliveredAt;
    const atrasou = !!t.due && pronta > onTimeLimit(t.due) + t.blockedMs;
    return Math.round(base * peso * (atrasou ? 0.6 : 1.0) * 10) / 10;
  }

  /** F6 — credita PE ao RESPONSÁVEL quando a entrega vira Verificada. Idempotente (scoreAwarded). */
  private creditIfVerified(t: Task) {
    if (!getFlags().progression) return;
    if (!t.verified || t.scoreAwarded > 0) return; // não verificada ou já creditada
    const who = normId(t.assignee);
    if (!who) return; // sem responsável -> não há a quem creditar
    const pe = this.computePE(t);
    if (pe <= 0) return;
    t.scoreAwarded = pe; // marca ANTES de persistir (anti-crédito-duplo)
    t.awardedTo = who; // quem recebeu (pra estornar a pessoa certa mesmo se reassignar)
    t.awardedWeek = currentWeekKey(); // semana do crédito (pra estornar na semana certa)
    const view = awardPE(who, t.assignee, pe);
    this.sendProgressTo(who, view);
    this.applyStatsTo(who, view.level); // F7: aplica bônus do novo nível ao vivo (level-up cura/sobe stats)
    if (getFlags().cosmetics) this.celebrateDelivery(who, pe, view.level); // F8: juice da entrega verificada
  }

  /** F8 — celebração da entrega verificada: burst no mundo (glória pública) + toast privado pro autor. */
  private celebrateDelivery(memberId: string, pe: number, level: number) {
    for (const c of this.clients) {
      const p = this.state.players.get(c.sessionId);
      if (p?.memberId !== memberId) continue;
      this.broadcast("celebrate", { x: Math.round(p.x), y: Math.round(p.y) }); // todos perto/no andar veem
      c.send("celebrate:self", { pe, level }); // toast só pro autor
      return; // posição é a mesma entre sessões do mesmo membro
    }
  }

  /** Manda o progresso atualizado pro cliente daquele membro, se online (HUD privado). */
  private sendProgressTo(memberId: string, view: ProgressView | undefined) {
    if (!view || !memberId) return;
    for (const c of this.clients) {
      const p = this.state.players.get(c.sessionId);
      if (p?.memberId === memberId) c.send("progress:self", view); // todas as sessões do membro
    }
  }

  /** F7 — stats upside-only derivados do nível. Baseline 100/20 SEMPRE preservado (flag off = baseline). */
  private statsFor(level: number): { maxHp: number; dmg: number } {
    if (!getFlags().stats) return { maxHp: 100, dmg: 20 };
    const lvl = Math.max(1, level || 1);
    return { maxHp: 100 + Math.min(lvl * 2, 20), dmg: 20 + Math.min(lvl, 6) }; // teto 120/26
  }

  /** Aplica os stats do nível a um Player online. SÓ SOBE (nunca rebaixa mid-sessão — upside-only). */
  private applyStatsTo(memberId: string, level: number) {
    if (!memberId || !getFlags().stats) return; // guarda própria (defesa em profundidade)
    const st = this.statsFor(level);
    // aplica a TODAS as sessões do membro (ex.: 2 abas), não só a 1a
    for (const c of this.clients) {
      const p = this.state.players.get(c.sessionId);
      if (p?.memberId !== memberId) continue;
      const leveledUp = st.maxHp > p.maxHp;
      p.level = level;
      p.maxHp = Math.max(p.maxHp, st.maxHp); // nunca abaixa (clawback não pune o combate)
      p.dmg = Math.max(p.dmg, st.dmg);
      if (leveledUp) p.hp = p.maxHp; // level-up cura (recompensa, nunca punição)
    }
  }

  /**
   * F3 — avalia a entrega com a IA (Haiku) em 2o plano. NUNCA trava o board: reviewDelivery
   * trata timeout/erro/sem-chave devolvendo null. >=7 verifica (libera o escrow) e publica a
   * nota; 4-6 e <4 NAO verificam e o feedback vai SEMPRE PRIVADO pro responsavel (vergonha
   * privada). Sem avaliacao -> deixa em escrow pro sign-off manual (degrada como o F2).
   */
  private async runAiReview(taskId: string, sessionId: string, image?: ProofImage) {
    const t0 = this.state.tasks.get(taskId);
    if (!t0) return;
    const deliveredAt0 = t0.deliveredAt; // token de identidade DESTA entrega (anti-race)
    // snapshot pro prompt (a tarefa pode mudar enquanto a IA pensa). A imagem (print) vem do
    // deliver e NAO fica guardada no card — e transitoria, so pra a IA avaliar.
    const result = await reviewDelivery({
      title: t0.title,
      desc: t0.desc,
      client: t0.client,
      unit: t0.unit,
      proof: t0.proof,
      image,
    });
    // re-busca: ignora resultado tardio se foi devolvida/movida/deletada/verificada OU
    // RE-ENTREGUE no meio (deliveredAt mudou) — senao a nota da entrega antiga aplicaria na nova.
    const t = this.state.tasks.get(taskId);
    if (!t || !t.delivered || t.col !== "feito" || t.verified || t.deliveredAt !== deliveredAt0) return;
    // feedback vai pro DONO ATUAL da entrega (sobrevive a reconexao via memberId; convidado cai no sessionId)
    const client = this.findDeliverer(t.deliveredBy, sessionId);
    if (!result) {
      // degradou: entrega fica em escrow (verificacao manual). Avisa so o responsavel.
      client?.send("ai:feedback", { status: "unavailable", score: -1, note: "" });
      return;
    }
    if (result.score >= 7) {
      // aprovado: gloria publica — verifica e mostra a nota a todos
      t.verified = true;
      t.verifiedBy = "IA";
      t.verifiedAt = Date.now();
      t.aiScore = result.score;
      t.aiNote = result.note;
      this.creditIfVerified(t); // F6: a IA aprovou -> credita PE (idempotente)
      this.persistBoard();
      client?.send("ai:feedback", { status: "verified", score: result.score, note: result.note });
    } else {
      // 4-6 (parcial) ou <4 (baixo): NAO verifica; feedback PRIVADO, nada publico no card
      const status = result.score >= 4 ? "partial" : "low";
      client?.send("ai:feedback", { status, score: result.score, note: result.note });
    }
  }

  /**
   * Acha o cliente que e o DONO ATUAL da entrega. Por memberId (sobrevive a reconexao: o
   * sessionId muda, mas o memberId nao). Convidado (deliveredBy = nome, sem memberId) cai no
   * sessionId capturado no deliver. Se ninguem casar (saiu de vez), o feedback se perde — ok:
   * a entrega fica em escrow e ele reentrega/ve o estado quando voltar.
   */
  private findDeliverer(deliveredBy: string, fallbackSessionId: string): Client | undefined {
    if (deliveredBy) {
      for (const c of this.clients) {
        const p = this.state.players.get(c.sessionId);
        if (p?.memberId && p.memberId === deliveredBy) return c;
      }
    }
    return this.clients.find((c) => c.sessionId === fallbackSessionId);
  }

  /** Serializa o board atual (tarefas + cores de cliente/membro) e agenda a gravacao. */
  private persistBoard() {
    const tasks: TaskData[] = [];
    this.state.tasks.forEach((t) => {
      tasks.push({
        id: t.id,
        title: t.title,
        desc: t.desc,
        assignee: t.assignee,
        client: t.client,
        due: t.due,
        col: t.col,
        order: t.order,
        archived: t.archived,
        unit: t.unit,
        createdAt: t.createdAt,
        completedAt: t.completedAt,
        committedDue: t.committedDue,
        dueChanges: t.dueChanges,
        delivered: t.delivered,
        deliveredAt: t.deliveredAt,
        deliveredBy: t.deliveredBy,
        deliveryFormat: t.deliveryFormat,
        proof: t.proof,
        deliverNote: t.deliverNote,
        verified: t.verified,
        verifiedBy: t.verifiedBy,
        verifiedAt: t.verifiedAt,
        aiScore: t.aiScore,
        aiNote: t.aiNote,
        blockReason: t.blockReason,
        blockedMs: t.blockedMs,
        blockedAt: t.blockedAt,
        scoreAwarded: t.scoreAwarded,
        awardedTo: t.awardedTo,
        awardedWeek: t.awardedWeek,
        size: t.size,
        clientWeight: t.clientWeight,
        recurId: t.recurId,
      });
    });
    const clients: ClientColor[] = [];
    this.state.clientColors.forEach((color, name) => clients.push({ name, color }));
    const members: ClientColor[] = [];
    this.state.memberColors.forEach((color, name) => members.push({ name, color }));
    saveBoard({
      tasks,
      clients,
      members,
      removedClients: [...this.removedClients],
      removedMembers: [...this.removedMembers],
      lastDailyAt: this.lastDailyAt,
      recurring: this.recurring,
      templates: this.templates,
    });
  }

  // ---------- cofre: helpers ----------

  /**
   * Autentica a acao no cofre. Devolve o memberId (trim) se o solicitante e membro logado;
   * senao manda "vault:denied" e devolve "". NUNCA confie em memberId vindo do payload — usa
   * SO o do Player (que veio do token verificado no onAuth).
   */
  private vaultAuth(client: Client): string {
    const p = this.state.players.get(client.sessionId);
    const mid = (p?.memberId || "").trim();
    if (mid === "") {
      client.send("vault:denied", {});
      return "";
    }
    return mid;
  }

  /** Nome de quem está mexendo no cofre, pro registro (só chamar depois do vaultAuth). */
  private vaultWho(client: Client): string {
    const mid = this.state.players.get(client.sessionId)?.memberId ?? "";
    return getMember(mid)?.displayName || mid;
  }

  // ---------- liberação de membros ----------

  private approves(client: Client): boolean {
    return isApprover(this.state.players.get(client.sessionId)?.memberId ?? "");
  }

  /** Avisa quem aprova que há gente esperando (na entrada dele e a cada pedido novo). */
  private notifyApprovers(only?: Client): void {
    const names = listAccess()
      .filter((a) => a.access === "pending")
      .map((a) => a.name);
    if (!names.length) return;
    for (const c of only ? [only] : this.clients) {
      if (this.approves(c)) c.send("access:request", { count: names.length, names: names.slice(-3) });
    }
  }

  /** Aplica AO VIVO a mudança de liberação às sessões abertas daquele login. */
  private applyAccess(memberId: string): void {
    const ok = accessOf(memberId) === "ok";
    for (const c of this.clients) {
      if (this.loginOf.get(c.sessionId) !== memberId) continue;
      const p = this.state.players.get(c.sessionId);
      if (!p || !!p.memberId === ok) continue;
      p.memberId = ok ? memberId : "";
      c.send(ok ? "access:granted" : "access:revoked", {});
      if (!ok) c.send("vault:denied", {});
      this.hydrateMember(c, p);
    }
  }

  /** Nível, vida e HUD de progresso do membro (convidado = base 100/20). */
  private hydrateMember(client: Client, p: Player): void {
    const lvl = p.memberId ? getMember(p.memberId)?.level ?? 1 : 1;
    const st = p.memberId ? this.statsFor(lvl) : { maxHp: 100, dmg: 20 };
    p.level = lvl;
    p.maxHp = st.maxHp;
    p.dmg = st.dmg;
    p.hp = st.maxHp; // entra com vida cheia (até o teto do nível)
    if (getFlags().progression && p.memberId) {
      const view = getProgressView(p.memberId);
      if (view) client.send("progress:self", view);
    }
  }

  /** Corta uma string do payload no limite; se nao for string, devolve o fallback. */
  private vaultStr(v: unknown, max: number, fallback: string): string {
    return typeof v === "string" ? v.slice(0, max) : fallback;
  }

  /** Versao publica das entradas: SEM senha, COM hasPassword. Nunca vaza a senha. */
  private vaultPub(): EntryPub[] {
    return this.vaultEntries.map((e) => {
      const { password, ...rest } = e;
      return { ...rest, hasPassword: !!password };
    });
  }

  /** Re-manda "vault:list" (EntryPub[], sem senhas) so pros clientes com memberId != "". */
  private sendVaultListToAll(): void {
    const entries = this.vaultPub();
    for (const c of this.clients) {
      const p = this.state.players.get(c.sessionId);
      if ((p?.memberId || "").trim() === "") continue; // convidado nao recebe o cofre
      c.send("vault:list", { entries });
    }
  }

  /**
   * Identidade AUTENTICADA da sessão: vem do TOKEN emitido pelo /login (HMAC do memberId),
   * NUNCA do options.memberId cru — senão qualquer cliente se passa por outro (lê o progresso
   * privado, credita/estorna XP no nome alheio). Token ausente/inválido = convidado (memberId
   * vazio), que entra normalmente. O retorno vira client.auth.
   */
  onAuth(_client: Client, options: JoinOptions) {
    const token = String(options.authToken ?? "");
    const login = (token ? verifyToken(token) : null) ?? "";
    // `login` provou o PIN; só vira MEMBRO se estiver liberado (accessOf)
    return { login, memberId: accessOf(login) === "ok" ? login : "" };
  }

  onJoin(client: Client, options: JoinOptions = {}) {
    const p = new Player();
    p.name = String(options.name ?? "Convidado").slice(0, 16) || "Convidado";
    p.charId = clamp(Number(options.charId ?? 0) | 0, 0, 9);
    p.x = Number.isFinite(options.x) ? Number(options.x) : 496;
    p.y = Number.isFinite(options.y) ? Number(options.y) : 592;
    p.dir = 0;
    p.moving = false;
    // identidade AUTENTICADA (do onAuth), não do options cru
    const auth = client.auth as { memberId?: string; login?: string } | undefined;
    p.memberId = String(auth?.memberId ?? "").slice(0, 40);
    if (auth?.login) this.loginOf.set(client.sessionId, auth.login);
    this.state.players.set(client.sessionId, p);
    this.hydrateMember(client, p); // F6/F7: nível, stats e HUD persistidos
    if (auth?.login && !p.memberId) {
      client.send("access:pending", { approver: approverName() });
      this.notifyApprovers();
    } else if (this.approves(client)) this.notifyApprovers(client);
    console.log(`[OfficeRoom] entrou: ${p.name} (${client.sessionId}) — ${this.clients.length} online`);
  }

  onLeave(client: Client) {
    const sid = client.sessionId;
    const name = this.state.players.get(sid)?.name ?? "";
    this.state.players.delete(sid);
    this.loginOf.delete(sid);
    // F1/F2: limpa os DOIS motores; o som de saída vai só pra quem estava no raio
    // CURTO (mesmo raio do ding) e só se quem saiu tinha voz publicada
    this.aud.dropId(sid);
    const chimeOthers = this.chimeAud.dropId(sid);
    const wasInVoice = (this.lkSids.get(sid)?.sids.length ?? 0) > 0;
    if (wasInVoice && chimeOthers.length) {
      const bySid = new Map<string, Client>();
      for (const c of this.clients) bySid.set(c.sessionId, c);
      for (const otherId of chimeOthers) bySid.get(otherId)?.send("prox:leave", { sid, name });
    }
    this.lkSids.delete(sid);
    for (const key of [...this.appliedSubs.keys()]) {
      if (key.startsWith(`${sid}>`) || key.endsWith(`>${sid}`)) this.appliedSubs.delete(key);
    }
    for (const key of [...this.subFlight.keys()]) {
      if (key.startsWith(`${sid}>`) || key.endsWith(`>${sid}`)) this.subFlight.delete(key);
    }
    this.voiceReadyAt.delete(sid);
    revokeVoiceNonce(sid);
    this.emoteAt.delete(sid);
    this.drawRate.delete(sid);
    this.scribeSayAt.delete(sid);
    console.log(`[OfficeRoom] saiu: ${sid}`);
  }

  async onDispose() {
    this.endDaily(); // todos saíram sem encerrar: o "feito desde" de amanhã precisa contar daqui
    this.disposed = true; // continuações async em voo param de mutar estado/disco
    // F8: a sala Colyseus tem autoDispose — quando TODOS desconectam no fim da reunião,
    // o clock morre antes do grace de 60s e as sessões abertas sumiriam com o transcript.
    // Drena e fecha cada uma AQUI (o Colyseus aguarda a promise do onDispose, inclusive
    // no SIGTERM do redeploy) ANTES dos flushes, pra ata/tarefas entrarem no board.
    const pending = this.scribe.drain();
    for (const s of pending) {
      try {
        await this.finishMeeting(s);
      } catch (e) {
        console.error("[scribe] falha ao fechar sessão no dispose:", (e as Error)?.message ?? e);
      }
    }
    // grava na hora qualquer edicao pendente no debounce antes da sala morrer.
    // No redeploy do Coolify (SIGTERM) o Colyseus faz shutdown gracioso e chama
    // onDispose — sem isso as ultimas alteracoes do board se perderiam.
    flushBoardSync();
    flushProgressSync(); // grava o progresso de gamificacao pendente tambem
    flushVaultSync(); // grava o cofre cifrado pendente tambem
    console.log("[OfficeRoom] sala encerrada (board + progresso + cofre gravados)");
  }
}
