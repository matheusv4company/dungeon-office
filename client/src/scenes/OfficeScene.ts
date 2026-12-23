import Phaser from "phaser";
import { charKey, ensureCharAnims, FRAME, loadSelection } from "../characters";
import { joinOffice, getStateCallbacks } from "../net/room";
import type { Room } from "../net/room";
import { VoiceManager } from "../net/voice";
import { KanbanBoard } from "../ui/kanban";
import { VaultPanel, type EntryPub, type VaultLogEntry } from "../ui/vault";
import { AtasPanel, type AtaView } from "../ui/atas";
import { Dock, noFocus, officeRoot, type DockState } from "../ui/dock";
import { MiniWindow } from "../ui/mini";
import { notifier } from "../ui/notify";
import { Presence, statusIcon, statusLine, type Seen } from "../ui/presence";
import { shareStage, type Person } from "../ui/stage";
import { drawHub, type DrawMsg } from "../ui/draw";
import { autoHex } from "../ui/taskview";
import { loadMember } from "../auth/login";
import { getFlags, getVaultEnabled } from "../net/config";
import { COLLISION } from "../mapCollision";
import { playProxChime, playHitSound, playDeathSound } from "../audio/chime";
import { SpeechScribe } from "../net/scribe";
import { daysToDue } from "../util/overdue";

const HUD_NARROW = 860; // abaixo disso o HUD do topo compacta (mesma medida do index.html)
const T = 32;
const COLS = 30;
const SPEED = 170;
const UI_DEPTH = 10000;

// ---- mapa em 3 andares (de cima pra baixo): praia · escritorio · cripta ----
const BEACH_ROWS = 16; // praia (topo)
const OFFICE_ROWS = 22; // escritorio (meio) — mantem o layout atual
const CRYPT_ROWS = 18; // cripta (baixo)
const OY = BEACH_ROWS + 1; // 1a linha do escritorio (= sua parede de cima)
const DIV1 = OY; // divisoria praia/escritorio
const DIV2 = OY + OFFICE_ROWS - 1; // divisoria escritorio/cripta
const CRYPT_Y0 = OY + OFFICE_ROWS; // 1a linha da cripta
const ROWS = CRYPT_Y0 + CRYPT_ROWS; // total de linhas
const W = COLS * T; // largura do mapa (px)
const H = ROWS * T; // altura do mapa (px)

// dir: 0=baixo, 1=cima, 2=esquerda, 3=direita
const DIR_NAME = ["down", "up", "left", "right"] as const;
const IDLE_FRAME = [FRAME.downIdle, FRAME.upIdle, FRAME.leftIdle, FRAME.rightIdle];

// chamas (tocha/braseiro): laranja padrao e verde amaldicoado (cripta)
type Flame = { glow: number; tints: [number, number, number] };
const FLAME_ORANGE: Flame = { glow: 0xff8a2e, tints: [0xfff3a0, 0xffb24d, 0xff6a2a] };
const FLAME_GREEN: Flame = { glow: 0x47ff9e, tints: [0xb6ffd8, 0x57ffb0, 0x23e57a] };

// voz: raios de proximidade (px) — queda quadratica (cai rapido com a distancia)
// F7 (V2): emojis disponíveis na barra (ESPELHA a whitelist EMOTES do OfficeRoom.ts)
const EMOTE_LIST = ["👍", "❤️", "😂", "🎉", "👏", "😮", "🔥", "✅"];
const VOICE_FULL = 40; // dentro disso: volume cheio (~1 tile)
const VOICE_MAX = 160; // alem disso: silencio (~5 tiles)
const VOICE_STALE_MS = 1500; // sem update de posicao ha mais que isso: nao confio (mudo)

// zonas de reuniao (px) — dentro de uma zona, so quem esta na MESMA zona se ouve.
// A posicao rastreada e o CENTRO do sprite, que fica ~0.6 tile ACIMA dos pes; por
// isso a zona sobe ate a parede de cima (OY) e encosta nas laterais — assim quem
// fica colado em qualquer parede continua dentro da bolha, e nada vaza pro lado de fora.
// Zonas de reunião (bolhas de áudio isoladas) — interior de cada sala PINTADA do escritório.
// y2 = TOPO da parede sul ((OY+19)*T), NÃO a base dela: o ponto rastreado é o CENTRO do
// sprite (~14-26px acima dos pés). Com y2 na base, quem andava no CORREDOR público colado
// na parede tinha o centro dentro da zona e ouvia a reunião inteira (vazamento provado no
// review V2). Quem está DENTRO encostado na parede tem centro ≤ (OY+19)*T-26 — segue coberto.
// ESPELHA server/src/voice/audibility.ts (manter em sincronia!).
const MEETING_ZONES = [
  { x1: 5 * T, y1: (OY + 13) * T, x2: 12 * T, y2: (OY + 19) * T }, // sala azul (baixo-esq)
  { x1: 18 * T, y1: (OY + 6) * T, x2: 26 * T, y2: (OY + 12) * T }, // sala vermelha (cima-dir)
  { x1: 18 * T, y1: (OY + 13) * T, x2: 26 * T, y2: (OY + 19) * T }, // sala dourada (baixo-dir)
];
function zoneAt(x: number, y: number): number {
  for (let i = 0; i < MEETING_ZONES.length; i++) {
    const z = MEETING_ZONES[i];
    if (x >= z.x1 && x <= z.x2 && y >= z.y1 && y <= z.y2) return i;
  }
  return -1;
}

// qual andar um Y representa (0=praia, 1=escritorio, 2=cripta)
function floorOfY(y: number): number {
  if (y < OY * T) return 0;
  if (y < CRYPT_Y0 * T) return 1;
  return 2;
}

// PRNG determinístico (mulberry32) — rachaduras do terremoto iguais a cada load (mapa estável)
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rect = { c: number; r: number; w: number; h: number };
type Decor = [col: number, row: number, key: string];
type Remote = {
  sprite: Phaser.GameObjects.Sprite;
  label: Phaser.GameObjects.Text;
  ring: Phaser.GameObjects.Ellipse;
  hand: Phaser.GameObjects.Text;
  hpBg: Phaser.GameObjects.Rectangle;
  hpFill: Phaser.GameObjects.Rectangle;
  body: Phaser.GameObjects.Rectangle; // corpo físico invisível (colisão com o player local)
  hp: number;
  dmgAt: number; // quando levou dano por ultimo (ms da cena); 0 = nunca
  name: string; // nome-base (sem o título de cosmético), pra recompor o label
  cosLevel: number; // último nível renderizado no cosmético (-1 = ainda não)
};

/** F8 — título de cosmético por nível (escassez progressiva). "" = sem título (baseline/flag off). */
function cosmeticTitle(level: number): string {
  if (!level || level < 2) return "";
  const badge = level >= 10 ? "👑 " : level >= 8 ? "🔥 " : level >= 5 ? "⚔ " : "";
  return `Lv.${level} ${badge}`;
}
/** Tint de prestígio (só no topo, pra não "sujar" o sprite nos níveis baixos). null = sem tint. */
function cosmeticTint(level: number): number | null {
  return level >= 10 ? 0xffe39a : null; // dourado suave no Lv10+
}

export class OfficeScene extends Phaser.Scene {
  private player!: Phaser.Physics.Arcade.Sprite;
  private cursors!: Phaser.Types.Input.Keyboard.CursorKeys;
  private keys!: Record<"W" | "A" | "S" | "D", Phaser.Input.Keyboard.Key>;
  private obstacles: Phaser.GameObjects.GameObject[] = [];
  private charIndex = 0;
  private authToken = ""; // token de sessão do /login (vazio = convidado)
  private paintedMap = false; // re-skin: usa os fundos pintados dos 3 andares
  private nameLabel!: Phaser.GameObjects.Text;

  // multiplayer
  private room?: Room;
  private remotes = new Map<string, Remote>();
  private remoteBodies?: Phaser.Physics.Arcade.Group; // corpos de colisão dos remotos (personagem↔personagem)
  // F2: último aviso sonoro por pessoa (cooldown POR DIREÇÃO — nunca engole a transição oposta)
  private proxChimeAt = new Map<string, { at: number; entered: boolean }>();
  private voiceNonce = ""; // F1 hardening: nonce de uso da sessão pro /token do LiveKit
  private shareAudioHintShown = false; // F3: dica de share com som (1x por sessão)
  private dock?: Dock; // barra de ícones + emojis (DOM, centro inferior)
  // ---- F8: escriba de reuniões ----
  private scribe?: SpeechScribe;
  private scribePaused = false; // pausa PESSOAL da transcrição (botão no badge)
  private scribeBadge?: HTMLDivElement;
  private lastScribeEval = 0; // throttle da elegibilidade (~600ms)
  private scribeRecZones = new Set<number>(); // zonas com sessão ABERTA no servidor (verdade real)
  private scribeOutbox = ""; // falas aguardando envio (espaçado — anti-flood do servidor)
  private scribeSentAt = 0;
  private scribeFlushT?: number;
  private lastSent = 0;
  private lastDir = 0;

  // voz
  private voice = new VoiceManager();
  private micMenu?: HTMLDivElement;
  private lastSharing = false;
  private presence?: Presence; // meu status e os avisos do computador
  private mini?: MiniWindow; // janelinha por cima das outras janelas
  private voiceBusy = false; // connect em andamento: ignora cliques repetidos
  private shareBusy = false;
  private voiceOn = false;
  private lastMic = false;
  private sessionId = "";
  private meetingBadge?: Phaser.GameObjects.Text;
  private rosterHeader?: Phaser.GameObjects.Text;
  private rosterRows: Phaser.GameObjects.Text[] = [];
  private localRing?: Phaser.GameObjects.Ellipse;
  private reconnectBadge?: Phaser.GameObjects.Text;
  private leaving = false;
  private reconnecting = false;

  // levantar a mao (pedir pra falar)
  private handRaised = false;
  private handKey?: Phaser.Input.Keyboard.Key;
  private localHand?: Phaser.GameObjects.Text;
  private lastHandsSig = "";
  // F5 — visão própria do atraso (nuvem privada) + clima do escritório (agregado, sem nomes)
  private localCloud?: Phaser.GameObjects.Text; // nuvenzinha SÓ sobre o meu avatar (só eu vejo)
  private myOverdue = 0; // qtas tarefas MINHAS estão atrasadas (recalc por timer)
  private climateEl?: HTMLDivElement; // badge HUD do clima (DOM)
  private climateLabel?: HTMLSpanElement;
  private climateTimer?: ReturnType<typeof setInterval>;
  // F6 — HUD discreto do MEU progresso (nível/XP/% vs própria média)
  private progressEl?: HTMLDivElement;
  private prevHand = new Map<string, boolean>(); // sid -> mao levantada (p/ detectar a subida)

  // bola de fogo (espaco) — efeito efemero sincronizado
  private fireKey?: Phaser.Input.Keyboard.Key;
  private lastFire = 0;

  // ---- controles de toque (mobile) ----
  private isTouch = false;
  private joyBase?: Phaser.GameObjects.Arc;
  private joyThumb?: Phaser.GameObjects.Arc;
  private joyVec = { x: 0, y: 0 }; // direção analógica do joystick (-1..1)
  private joyId = -1; // pointer.id que controla o joystick (-1 = nenhum)
  private joyR = 56; // raio da base do joystick
  private fireBtn?: Phaser.GameObjects.Text;
  private pinchPrev = 0; // distância anterior entre 2 dedos (pinça)
  private voiceBgTimer?: ReturnType<typeof setInterval>; // recalcula proximidade com a aba oculta
  private lastPosAt = new Map<string, number>(); // sid -> ms do ultimo update de posicao (frescor)
  private lastVoiceRecalc = 0; // throttle do recalculo dirigido por update de posicao (WS)
  private kanban?: KanbanBoard; // gestor de tarefas (overlay)
  private vault?: VaultPanel; // Central de Senhas (cofre — overlay)
  private atas?: AtasPanel; // 📋 Atas das reuniões (overlay)

  // HP / dano / morte
  private dead = false;
  private myHpBg?: Phaser.GameObjects.Rectangle;
  private myHpFill?: Phaser.GameObjects.Rectangle;
  private myHp = 100;
  private myMaxHp = 100; // F7 — meu HP máximo (100..120 por nível); a barra usa hp/maxHp
  private myDmgAt = 0;
  private myName = ""; // F8 — meu nome-base (pra recompor o label com o título de cosmético)
  private myCosLevel = -1; // F8 — último nível renderizado no meu cosmético
  private deathOverlay?: HTMLDivElement;

  // camera/zoom — HUD fica numa camera propria pra NAO escalar com o zoom
  private uiCam?: Phaser.Cameras.Scene2D.Camera;
  private instr?: Phaser.GameObjects.Text; // dica de controles (topo)
  private hudLayer?: Phaser.GameObjects.Layer;
  private callToast?: HTMLDivElement;
  private onResizeRef?: (g: Phaser.Structs.Size) => void;

  // andares (0=praia, 1=escritorio, 2=cripta) — so o atual fica visivel.
  // Objetos ficam na lista da cena (nao em Layers) pra preservar o y-sort global.
  private floorObjs: Phaser.GameObjects.GameObject[][] = [];
  private currentFloor = 1;
  private stairs: Array<{ x1: number; y1: number; x2: number; y2: number; tx: number; ty: number }> = [];
  private stairLatch = false;
  private floorCdUntil = 0;

  // escuridao da cripta: overlay quase preto com "buracos" de luz (tochas + player)
  private darkRT?: Phaser.GameObjects.RenderTexture;
  private cryptLights: Array<{ x: number; y: number }> = [];

  constructor() {
    super("office");
  }

  create() {
    const sel = loadSelection();
    this.charIndex = sel.index;
    this.myName = sel.name || "Convidado"; // F8 — nome-base pro cosmético
    this.myCosLevel = -1;
    // Identidade de gamificação só quando o login está ligado; senão entra como convidado.
    this.authToken = getFlags().login ? (loadMember()?.token ?? "") : "";
    this.remotes.clear();
    this.room = undefined;
    this.obstacles = [];
    this.leaving = false;
    this.reconnecting = false;
    // F5 — reset defensivo do clima/nuvem (consistente com os demais campos efêmeros)
    if (this.climateTimer) clearInterval(this.climateTimer);
    this.climateTimer = undefined;
    this.climateEl?.remove();
    this.climateEl = undefined;
    this.climateLabel = undefined;
    this.localCloud = undefined;
    this.myOverdue = 0;
    this.progressEl?.remove();
    this.progressEl = undefined;
    this.micMenu?.remove();
    this.micMenu = undefined;
    this.callToast?.remove();
    this.callToast = undefined;
    this.uiCam = undefined;
    this.hudLayer = undefined;
    this.lastSharing = false;
    this.voiceOn = false;
    this.lastMic = false;
    this.rosterHeader = undefined;
    this.rosterRows = [];
    this.instr = undefined;
    this.localRing = undefined;
    this.meetingBadge = undefined;
    this.reconnectBadge = undefined;
    this.handRaised = false;
    this.localHand = undefined;
    this.lastHandsSig = "";
    this.lastFire = 0;
    this.joyVec = { x: 0, y: 0 };
    this.joyId = -1;
    this.joyBase = undefined;
    this.joyThumb = undefined;
    this.fireBtn = undefined;
    this.pinchPrev = 0;
    if (this.voiceBgTimer) clearInterval(this.voiceBgTimer);
    this.voiceBgTimer = undefined;
    this.lastPosAt.clear();
    this.proxChimeAt.clear();
    this.prevHand.clear();
    this.personMenuClose?.(); // fecha + remove o listener (nao so o no DOM)
    this.kanban?.destroy();
    this.kanban = undefined;
    this.atas?.destroy();
    this.atas = undefined;
    this.dock?.destroy();
    this.dock = undefined;
    this.dropPresence();
    this.scribe?.setActive(false);
    this.scribeBadge?.remove();
    this.scribeBadge = undefined;
    this.scribePaused = false;
    if (this.scribeFlushT !== undefined) {
      window.clearTimeout(this.scribeFlushT);
      this.scribeFlushT = undefined;
    }
    this.scribeOutbox = "";
    this.vault?.destroy();
    this.vault = undefined;
    this.dead = false;
    this.myHp = 100;
    this.myMaxHp = 100;
    this.myDmgAt = 0;
    this.myHpBg = undefined;
    this.myHpFill = undefined;
    this.deathOverlay?.remove();
    this.deathOverlay = undefined;
    this.floorObjs = [[], [], []];
    this.currentFloor = 1;
    this.stairs = [];
    this.stairLatch = false;
    this.floorCdUntil = 0;
    this.darkRT = undefined;
    this.cryptLights = [];

    this.paintedMap = getFlags().paintedMap; // re-skin pintado (default on; PAINTED_MAP=0 desliga)

    // ---- grade de colisao (andares isolados; divisorias SEM passagem) ----
    const solid: boolean[][] = Array.from({ length: ROWS }, () =>
      Array<boolean>(COLS).fill(false),
    );
    const set = (c: number, r: number, v = true) => {
      if (r >= 0 && r < ROWS && c >= 0 && c < COLS) solid[r][c] = v;
    };
    for (let c = 0; c < COLS; c++) {
      set(c, 0);
      set(c, ROWS - 1);
      set(c, DIV1); // divisoria praia/escritorio (parede cheia)
      set(c, DIV2); // divisoria escritorio/cripta (parede cheia)
    }
    for (let r = 0; r < ROWS; r++) {
      set(0, r);
      set(COLS - 1, r);
    }
    // paredes internas do escritorio (sala de reuniao) — só no mapa antigo; o fundo pintado
    // não tem essas paredes, então com paintedMap deixamos só borda + divisórias.
    if (!this.paintedMap) {
      for (let r = 1; r <= 7; r++) set(9, OY + r);
      for (let c = 1; c <= 9; c++) set(c, OY + 7);
      set(4, OY + 7, false);
    }
    // Fundo pintado: colisão POR TILE detectada por PIXEL (chão vs objeto), do arquivo
    // mapCollision.ts (gerado por reskin-candidatas/classify.mjs e conferido no mapa aprovado).
    // Já inclui paredes, mar, pier (andável), móveis, árvores (só o TRONCO — a copa passa por
    // baixo via painted_canopy), sarcófagos e as paredes das salas de reunião (com porta).
    // A borda + divisórias (acima) garantem o isolamento entre andares.
    if (this.paintedMap) {
      const apply = (grid: string[], baseRow: number) => {
        for (let r = 0; r < grid.length; r++) {
          const row = grid[r];
          for (let c = 0; c < row.length; c++) if (row[c] === "1") set(c, baseRow + r);
        }
      };
      apply(COLLISION.beach, 0);
      apply(COLLISION.office, OY);
      apply(COLLISION.crypt, CRYPT_Y0);
    }

    // ---- objetos por andar (visibilidade alternada; tudo na lista da cena) ----
    this.floorObjs = [[], [], []];

    // ---- paredes: fisica unica (sempre colide) + visual em cada andar ----
    const walls = this.physics.add.staticGroup();
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        if (!solid[r][c]) continue;
        const key = (r * 7 + c) % 4 === 0 ? "wall2" : "wall";
        const w = walls.create(c * T + T / 2, r * T + T / 2, key) as Phaser.Physics.Arcade.Sprite;
        w.setDepth(1);
        if (this.paintedMap) w.setAlpha(0); // fundo pintado já tem as paredes; só a física fica
        const fr = r < OY ? 0 : r <= DIV2 ? 1 : 2;
        if (fr === 0) w.setTint(0xcdb98a);
        else if (fr === 2) w.setTint(0x4a4660);
        this.floorObjs[fr].push(w);
      }
    }
    // copias visuais das divisorias, pra aparecerem tambem do andar vizinho
    this.addDividerCopy(solid, DIV1, 0, 0xcdb98a); // teto da praia
    this.addDividerCopy(solid, DIV2, 2, 0x4a4660); // teto da cripta

    // ---- fundo + decoracao de cada andar (capturado na sua camada) ----
    this.makeFlameTexture();
    this.makeLightTexture("lightBig", 300);
    this.makeLightTexture("lightSmall", 190);
    this.buildFloorInto(0, () => {
      if (this.paintedMap) {
        this.add.image(0, 0, this.themed("painted_beach")).setOrigin(0, 0).setDepth(0);
        // copa das palmeiras por CIMA do personagem (depth 9000 > jogador, < UI 10000):
        // o tronco tem colisão; a copa não, e o personagem some atrás das folhas.
        this.add.image(0, 0, this.themed("painted_canopy")).setOrigin(0, 0).setDepth(9000);
        this.addStaircase(16, 14, false, "▼ Escritório", 16, 23); // chega no piso, abaixo da parede norte
      } else {
        this.add.tileSprite(0, 0, W, OY * T, "sand1").setOrigin(0).setDepth(0);
        this.buildBeach();
        this.drawCracks(10, OY * T - 10, { crack: 0x6b5836, edge: 0xe9d9a8, rubble: 0x5a4a2e });
      }
    });
    this.buildFloorInto(1, () => {
      if (this.paintedMap) {
        this.add.image(0, OY * T, this.themed("painted_office")).setOrigin(0, 0).setDepth(0);
        this.addStaircase(16, OY + 5, true, "▲ Praia", 16, 13); // sobe pra praia (dentro da sala, longe da parede)
        this.addStaircase(16, OY + 17, false, "▼ Cripta", 16, 42); // desce pra cripta
        // As paredes das 3 salas de reunião (com porta) já vêm na colisão detectada por pixel
        // (COLLISION.office). Aqui só os rótulos; interior = bolha de áudio (MEETING_ZONES).
        this.addRoomLabel("🗣️ Reunião", 8 * T, (OY + 16) * T);
        this.addRoomLabel("🗣️ Reunião", 21.5 * T, (OY + 9) * T);
        this.addRoomLabel("🗣️ Reunião", 21.5 * T, (OY + 16) * T);
      } else {
        this.add.tileSprite(0, OY * T, W, OFFICE_ROWS * T, "floor").setOrigin(0).setDepth(0);
        this.add.image(4 * T + T / 2, (OY + 7) * T + T / 2, "door_open").setDepth(1);
        this.buildOfficeDecor(OY);
        this.drawCracks(OY * T + 10, CRYPT_Y0 * T - 10, { crack: 0x2b2b33, edge: 0x8a8a95, rubble: 0x3a3a42 });
      }
    });
    this.buildFloorInto(2, () => {
      if (this.paintedMap) {
        this.add.image(0, CRYPT_Y0 * T, this.themed("painted_crypt")).setOrigin(0, 0).setDepth(0);
        this.addStaircase(16, CRYPT_Y0 + 2, true, "▲ Escritório", 16, 32); // sobe pro escritório
      } else {
        this.add.tileSprite(0, CRYPT_Y0 * T, W, (ROWS - CRYPT_Y0) * T, "crypt0").setOrigin(0).setDepth(0);
        this.buildCrypt();
        this.drawCracks(CRYPT_Y0 * T + 10, ROWS * T - 10, {
          crack: 0x07070d,
          edge: 0x3a3550,
          glow: 0x6ee7ff,
          rubble: 0x14121c,
        });
      }
    });

    // enfeites da época: ANTES do collider abaixo, que fotografa this.obstacles
    this.buildThemeProps();

    // ---- player ----
    ensureCharAnims(this, this.charIndex);
    const spawnX = 16 * T + T / 2;
    const spawnY = (OY + 13) * T + T / 2;
    this.player = this.physics.add
      .sprite(spawnX, spawnY, charKey(this.charIndex), FRAME.downIdle)
      .setDepth(spawnY);
    this.player.setSize(16, 12).setOffset(24, 46);
    this.physics.add.collider(this.player, walls);
    this.physics.add.collider(this.player, this.obstacles);
    // colisão personagem↔personagem: cada remoto tem um corpo imóvel (ver addRemote)
    this.remoteBodies = this.physics.add.group();
    this.physics.add.collider(this.player, this.remoteBodies);

    this.nameLabel = this.add
      .text(spawnX, spawnY - 30, sel.name || "Convidado", {
        fontFamily: "monospace",
        fontSize: "12px",
        color: "#ffffff",
        backgroundColor: "#00000099",
        padding: { x: 4, y: 2 },
      })
      .setOrigin(0.5)
      .setDepth(UI_DEPTH);

    this.localRing = this.add
      .ellipse(spawnX, spawnY + 16, 38, 18)
      .setStrokeStyle(3, 0x3aff6a)
      .setVisible(false)
      .setDepth(spawnY - 1);

    this.localHand = this.add
      .text(spawnX, spawnY - 60, "✋", { fontFamily: "monospace", fontSize: "18px" })
      .setOrigin(0.5)
      .setVisible(false)
      .setDepth(UI_DEPTH);

    // F5 — nuvenzinha PRIVADA do atraso: só sobre o MEU avatar e só eu vejo (não sincroniza,
    // não aparece em remotos). Estado do trabalho, nunca rótulo na pessoa. Criada aqui (antes
    // da uiCam) pra já entrar no snapshot que a câmera de HUD ignora.
    this.localCloud = this.add
      .text(spawnX, spawnY - 56, "🌧️", { fontFamily: "monospace", fontSize: "16px" })
      .setOrigin(0.5)
      .setVisible(false)
      .setDepth(UI_DEPTH);

    this.myHpBg = this.add
      .rectangle(spawnX, spawnY - 44, 32, 6, 0x000000, 0.6)
      .setOrigin(0.5)
      .setVisible(false)
      .setDepth(UI_DEPTH);
    this.myHpFill = this.add
      .rectangle(spawnX - 15, spawnY - 44, 30, 4, 0x3aff6a)
      .setOrigin(0, 0.5)
      .setVisible(false)
      .setDepth(UI_DEPTH);

    // ---- camera + input + HUD ----
    this.physics.world.setBounds(0, 0, W, H);
    this.cameras.main.startFollow(this.player, true); // segue o player — sempre no centro
    this.applyFloor(this.currentFloor); // mostra so o andar atual + cor de fundo

    const kb = this.input.keyboard!;
    this.cursors = kb.createCursorKeys();
    this.keys = {
      W: kb.addKey(Phaser.Input.Keyboard.KeyCodes.W),
      A: kb.addKey(Phaser.Input.Keyboard.KeyCodes.A),
      S: kb.addKey(Phaser.Input.Keyboard.KeyCodes.S),
      D: kb.addKey(Phaser.Input.Keyboard.KeyCodes.D),
    };
    this.handKey = kb.addKey(Phaser.Input.Keyboard.KeyCodes.H); // levantar/baixar a mao
    this.fireKey = kb.addKey(Phaser.Input.Keyboard.KeyCodes.SPACE); // bola de fogo

    // celular/tablet (ponteiro grosso) → habilita controles de toque
    this.isTouch = window.matchMedia("(pointer: coarse)").matches;
    const hint = this.isTouch
      ? "Arraste no canto ⬋ pra andar  ·  🔥 atira  ·  toque num nome — chamar/ir até"
      : "WASD/setas — andar · scroll — zoom · clique num nome — chamar/ir até · H — mão · espaço — 🔥";
    const instr = this.add
      .text(12, 12, hint, {
        fontFamily: "monospace",
        fontSize: this.isTouch ? "11px" : "14px",
        color: "#ffffff",
        backgroundColor: "#000000aa",
        padding: { x: 8, y: 5 },
      })
      .setScrollFactor(0)
      .setDepth(UI_DEPTH);

    // ---- HUD em camera propria + zoom no scroll ----
    this.instr = instr;
    this.setupUiCameraAndZoom([instr]);
    this.fitHud();
    this.setupTouchControls(); // joystick + botão de fogo (só no toque)

    // ---- clima do escritório (F5) + progresso (F6) + multiplayer ----
    this.setupClimate();
    this.setupProgress();
    void this.connectMultiplayer(sel.name || "Convidado", spawnX, spawnY);
  }

  // ---------- multiplayer ----------

  private async connectMultiplayer(name: string, x: number, y: number) {
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.leaving = true;
      this.voice.disconnect();
      this.micMenu?.remove();
      this.micMenu = undefined;
      this.callToast?.remove();
      this.callToast = undefined;
      this.deathOverlay?.remove();
      this.deathOverlay = undefined;
      if (this.voiceBgTimer) clearInterval(this.voiceBgTimer);
      this.voiceBgTimer = undefined;
      if (this.climateTimer) clearInterval(this.climateTimer);
      this.climateTimer = undefined;
      this.climateEl?.remove();
      this.climateEl = undefined;
      this.progressEl?.remove();
      this.progressEl = undefined;
      this.kanban?.destroy();
      this.kanban = undefined;
      this.vault?.destroy();
      this.vault = undefined;
      this.dock?.destroy();
      this.dock = undefined;
      this.dropPresence();
      if (this.onResizeRef) {
        this.scale.off(Phaser.Scale.Events.RESIZE, this.onResizeRef);
        this.onResizeRef = undefined;
      }
      try {
        this.room?.leave();
      } catch {
        /* ignore */
      }
    });

    // Mantem a proximidade da voz viva mesmo com a aba em 2o plano: o loop do
    // jogo (RAF) congela quando oculto, mas este timer continua e recalcula
    // ~1x/s usando as posicoes que chegam pelo WebSocket — mata o vazamento
    // sem precisar mutar quem esta perto. No 1o plano o update() ja cuida.
    this.voiceBgTimer = setInterval(() => {
      if (!document.hidden) return;
      this.recomputeVoiceProximity(); // protege o OUVINTE (recalcula proximidade)
      // mantem a posicao do FALANTE fresca mesmo com a aba oculta (RAF congelado):
      // o servidor recarimba `t`, senao os outros o mutariam por staleness mesmo
      // estando presente. Combinado com a trava de frescor, fecha o vazamento.
      this.room?.send("move", {
        x: Math.round(this.player.x),
        y: Math.round(this.player.y),
        dir: this.lastDir,
        moving: false,
      });
    }, 700);

    try {
      const room = await joinOffice({ name, charId: this.charIndex, x, y, authToken: this.authToken });
      this.wireRoom(room, name, x, y);
      console.log("[net] conectado:", room.sessionId);
    } catch (e) {
      console.warn("[net] multiplayer indisponível (servidor offline?)", e);
      this.scheduleReconnect(name, x, y);
    }
  }

  private wireRoom(room: Room, name: string, x: number, y: number) {
    this.room = room;
    this.sessionId = room.sessionId;
    this.reconnecting = false;
    // F1: sempre que a voz (re)conectar no LiveKit, avisa o servidor pra ele
    // ressincronizar as assinaturas de áudio deste participante (motor de audibilidade).
    this.voice.onReady = () => {
      try {
        this.room?.send("voice:ready", {});
      } catch {
        /* sala caiu no meio — o refresh periódico do servidor cobre */
      }
    };
    // F1 hardening (review V2): o /token agora exige um NONCE emitido pelo servidor e
    // atado a ESTA sessão — cliente nenhum consegue mintar token de outra identidade
    // (impersonar ouvinte furaria o motor de audibilidade). Pede o nonce já.
    this.voiceNonce = "";
    room.onMessage("voice:nonce", (m: { nonce?: string }) => {
      if (this.room !== room) return;
      this.voiceNonce = String(m?.nonce ?? "");
      // reparo dirigido por EVENTO (não só pelo loop de espera): se a voz ficou com
      // identidade morta esperando o nonce, conserta agora (review final)
      this.fixVoiceIdentity();
    });
    room.send("voice:nonce?");
    // Se a voz ja estava ligada e o sessionId mudou (reconexao), reconecta a voz
    // com a nova identidade — senao ela "some" pra todos por mismatch de ID.
    if (this.voice.connected && this.voice.getIdentity() !== room.sessionId) {
      void this.reconnectVoiceWhenNonceArrives(room, name);
    } else if (this.voice.connected) {
      // reconexão do COLYSEUS com a voz já de pé: ressincroniza as assinaturas também
      this.voice.onReady?.();
    }
    this.setupKanban(room);
    this.setupVault(room);
    this.setupAtas(room);
    this.setupDock();
    this.presence?.announce();
    // F7 (V2): emoji flutuante em cima do autor (o servidor valida whitelist + rate limit)
    // laser e caneta: a cor sai do nome, então é a mesma na tela de todo mundo
    drawHub.me = room.sessionId;
    drawHub.send = (m) => room.send("draw", m);
    drawHub.whois = (id) => {
      const name = String((room.state as any).players?.get(id)?.name ?? "");
      return name ? { name, color: autoHex(name) } : undefined;
    };
    room.onMessage("draw", (m: DrawMsg & { by: string }) => drawHub.receive(m.by, m));
    room.onMessage("emote", (m: { sid?: string; e?: string }) => {
      if (this.room !== room) return;
      this.showEmote(String(m?.sid ?? ""), String(m?.e ?? ""));
    });
    const $ = getStateCallbacks(room) as (obj: unknown) => any;
    $(room.state).players.onAdd((player: any, sid: string) => {
      if (sid !== room.sessionId) this.addRemote(sid, player);
      // frescor da posicao: o servidor carimba `t` a cada move (mesmo parado),
      // entao `t` muda ~80ms enquanto a pessoa esta viva. Se parar de chegar, a
      // posicao dela esta stale e nao da pra confiar nela pro audio (vazamento).
      this.lastPosAt.set(sid, performance.now());
      $(player).listen("t", () => {
        this.lastPosAt.set(sid, performance.now());
        // FECHA O VAZAMENTO DE 2o PLANO: com a aba oculta o RAF (update) congela e
        // o setInterval do navegador e estrangulado (>=1s, ate ~60s), entao o audio
        // de quem se afastou continuava tocando ate o timer disparar. Os updates de
        // posicao chegam pelo WebSocket SEM esse throttle — entao recalculamos a
        // proximidade aqui e re-mutamos na hora quem saiu de perto.
        if (!document.hidden) return; // em 1o plano o update() ja recalcula por frame
        const now = performance.now();
        if (now - this.lastVoiceRecalc > 120) {
          this.lastVoiceRecalc = now;
          this.recomputeVoiceProximity();
        }
      });
      this.refreshRoster();
    });
    $(room.state).players.onRemove((_p: any, sid: string) => {
      this.lastPosAt.delete(sid);
      this.prevHand.delete(sid);
      this.voice.dropTrack(sid); // some a faixa de voz junto com o jogador
      this.removeRemote(sid);
      this.refreshRoster();
    });
    room.onLeave(() => {
      if (this.leaving || this.dead || this.room !== room) return;
      this.handleDisconnect(name, x, y);
    });
    room.onMessage("call:status", (m: Seen & { name?: string }) => {
      if (this.room !== room) return;
      const wait = m.status === "busy" ? "O aviso chegou sem barulho." : "O aviso fica esperando na tela.";
      this.showToast(`${statusIcon(m)} ${String(m.name ?? "")} · ${statusLine(m)}. ${wait}`, "#4a3a5a", 5000);
    });
    room.onMessage("task:assigned", (m: { by?: string; title?: string; n?: number }) => {
      if (this.room !== room) return;
      const n = Number(m?.n ?? 1);
      const text = `📋 ${String(m?.by || "Alguém")} te passou ${n > 1 ? `${n} tarefas` : `"${String(m?.title ?? "")}"`}`;
      this.showToast(text, "#33445a", 5000);
      notifier.push(text, "task", this.presence?.busy);
    });
    room.onMessage("called", (m: { from: string; name: string; x: number; y: number; quiet?: boolean }) => {
      if (this.room !== room) return;
      this.onCalled(m);
    });
    room.onMessage("fireball", (m: { x: number; y: number; dir: number }) => {
      if (this.room !== room) return;
      if (floorOfY(m.y) === this.currentFloor) this.spawnFireball(m.x, m.y, m.dir);
    });
    room.onMessage("died", () => {
      if (this.room !== room) return;
      playDeathSound(); // som LOCAL de morte (só quem morreu ouve)
      this.onDied();
    });
    // F8 (V2): quais salas estão REALMENTE gravando (sessão aberta no servidor) — o
    // badge só pode dizer "🔴 transcrevendo" quando a sessão existe de verdade.
    room.onMessage("meeting:rec", (m: { zones?: number[] }) => {
      if (this.room !== room) return;
      this.scribeRecZones = new Set(Array.isArray(m?.zones) ? m.zones : []);
      this.lastScribeEval = 0; // re-avalia o badge já
    });
    // F8 (V2): a ata da reunião ficou pronta (tarefas 🤖 já estão no gestor)
    room.onMessage("meeting:ata", (m: { tarefas?: number }) => {
      if (this.room !== room) return;
      const n = Number(m?.tarefas ?? 0);
      this.showToast(
        `📋 Ata da reunião pronta${n ? ` — ${n} tarefa(s) 🤖 criada(s)` : ""} (veja o Gestor)`,
        "#15803d",
        5000,
      );
    });
    // F4 (V2): entrega REJEITADA pelo servidor — mostra o motivo (fim do "cliquei e nada").
    room.onMessage("task:deliverError", (m: { reason?: string }) => {
      if (this.room !== room) return;
      this.showToast("⚠️ Entrega não registrada: " + String(m?.reason ?? "erro desconhecido"), "#7a2a2a", 5200);
    });
    room.onMessage("board:error", (m: { reason?: string }) => {
      if (this.room === room) this.showToast("⚠️ " + String(m?.reason ?? "Não deu certo."), "#7a2a2a", 4500);
    });
    // F2 (V2): aviso sonoro de proximidade — o SERVIDOR decide quando alguém entrou/saiu
    // do alcance da voz (mesmos eventos que controlam as assinaturas de áudio da F1, então
    // o som NUNCA diverge do que você realmente ouve). Cooldown por pessoa contra flap.
    room.onMessage("prox:enter", (m: { sid?: string; name?: string }) => {
      if (this.room !== room) return;
      this.proxChime(String(m?.sid ?? ""), true);
    });
    room.onMessage("prox:leave", (m: { sid?: string; name?: string }) => {
      if (this.room !== room) return;
      this.proxChime(String(m?.sid ?? ""), false);
    });
    // Cofre (Central de Senhas): repassa as respostas do servidor pro painel. Guard padrão
    // (this.room !== room) evita handler de sala antiga disparar após reconexão.
    room.onMessage("vault:list", (m: { entries?: EntryPub[] }) => {
      if (this.room !== room) return;
      this.vault?.onList(Array.isArray(m?.entries) ? m.entries : []);
    });
    room.onMessage("vault:secret", (m: { id?: string; password?: string }) => {
      if (this.room !== room) return;
      this.vault?.onSecret(String(m?.id ?? ""), String(m?.password ?? ""));
    });
    room.onMessage("vault:imported", (m: { count?: number }) => {
      if (this.room !== room) return;
      this.vault?.onImported(Number(m?.count ?? 0));
    });
    room.onMessage("vault:log", (m: { log?: VaultLogEntry[] }) => {
      if (this.room === room) this.vault?.onLog(Array.isArray(m?.log) ? m.log : []);
    });
    // Liberação de membros: quem acabou de criar o PIN entra como convidado até ser aprovado.
    room.onMessage("access:pending", (m: { approver?: string }) => {
      if (this.room !== room) return;
      const who = m?.approver ? `${m.approver} precisa` : "Alguém do time precisa";
      this.showToast(`🔑 ${who} liberar o seu acesso. Por enquanto você está como convidado.`, "#7a6a2a", 9000);
    });
    room.onMessage("access:granted", () => {
      if (this.room === room) this.showToast("✅ Seu acesso foi liberado!", "#2a7a3a", 5000);
    });
    room.onMessage("access:revoked", () => {
      if (this.room === room) this.showToast("🔒 Seu acesso de membro foi retirado.", "#7a2a2a", 6000);
    });
    room.onMessage("access:request", (m: { count?: number; names?: string[] }) => {
      if (this.room !== room) return;
      const n = Number(m?.count ?? 0);
      const names = (m?.names ?? []).join(", ");
      this.kanban?.setPendingAccess(n);
      const who = `${n === 1 ? "1 pessoa espera" : `${n} pessoas esperam`} a sua aprovação (${names}${n > 3 ? "…" : ""})`;
      this.showToast(`🔑 ${who}. Veja em Gestor › Acessos`, "#4a3a5a", 8000);
      notifier.push(`🔑 ${who}`, "access", this.presence?.busy);
    });
    room.onMessage("vault:denied", () => {
      if (this.room !== room) return;
      this.vault?.onDenied();
    });
    // F5: alguém pediu reforço pro time (cooperação) — toast pra todos os outros.
    room.onMessage("daily:started", (m: { by?: string }) => {
      if (this.room !== room || this.kanban?.isOpen()) return; // aberto: o gestor já entra sozinho
      this.ring(`☀️ ${String(m?.by ?? "Alguém")} começou a daily`, "daily", "Entrar", () => this.kanban?.open(false), 60_000);
    });
    room.onMessage("help:called", (m: { name?: string }) => {
      if (this.room !== room) return;
      const text = `🆘 ${String(m?.name ?? "Alguém")} pediu reforço!`;
      if (!this.presence?.busy) this.playBeep();
      this.showToast(text, "#b9892a", 3000);
      notifier.push(text, "help", this.presence?.busy);
    });
    // F6: meu progresso (privado) — re-hidratado no join e atualizado a cada entrega creditada.
    room.onMessage(
      "progress:self",
      (v: {
        level?: number;
        xpInLevel?: number;
        xpToNext?: number;
        weekPE?: number;
        baseline?: number;
        pct?: number;
        delivered?: number;
      }) => {
        if (this.room !== room) return;
        this.updateProgressHud({
          level: Number(v?.level ?? 1),
          xpInLevel: Number(v?.xpInLevel ?? 0),
          xpToNext: Number(v?.xpToNext ?? 0),
          weekPE: Number(v?.weekPE ?? 0),
          baseline: Number(v?.baseline ?? 0),
          pct: Number(v?.pct ?? 0),
          delivered: Number(v?.delivered ?? 0),
        });
      },
    );
    // F8: celebração da entrega — burst no mundo (todos no andar veem) + toast privado.
    room.onMessage("celebrate", (m: { x?: number; y?: number }) => {
      if (this.room !== room || !getFlags().cosmetics) return;
      const x = Number(m?.x);
      const y = Number(m?.y);
      if (Number.isFinite(x) && Number.isFinite(y) && floorOfY(y) === this.currentFloor) {
        this.celebrateBurst(x, y);
      }
    });
    room.onMessage("celebrate:self", (m: { pe?: number; level?: number }) => {
      if (this.room !== room || !getFlags().cosmetics) return;
      this.showToast(`✨ Entrega registrada! +${Number(m?.pe ?? 0)} PE · Nível ${Number(m?.level ?? 1)}`, "#15803d", 2600);
    });
    this.refreshRoster();
    this.showReconnecting(false);
    this.time.delayedCall(8000, () => this.offerNotifications());
  }

  /** (Re)cria o gestor de tarefas ligado a sala atual (rebind em reconexao). */
  private setupKanban(room: Room) {
    const wasOpen = this.kanban?.isOpen() ?? false;
    this.kanban?.destroy();
    this.kanban = new KanbanBoard(room);
    this.kanban.onStreamChange = (on) => {
      this.room?.send("board:stream", { on });
    };
    // Enquanto o board (overlay DOM) está aberto, desliga o PONTEIRO do Phaser — senão o clique
    // no kanban vaza pro canvas embaixo e muta o mic / chama alguém sem querer. NÃO mexo no
    // teclado aqui: o update() já gerencia isso por frame (kbd.enabled + disableGlobalCapture),
    // e pré-setar keyboard.enabled desincronizaria aquele gatilho e travaria digitar espaço/WASD.
    this.kanban.onOpenChange = (open) => {
      if (open) {
        this.input.enabled = false;
      } else {
        // Religa DEPOIS que o gesto de fechar termina, não na hora: o "✕ Fechar" fica no MESMO
        // canto do botão de voz; religar no meio do clique deixa o Phaser processar esse clique no
        // botão de mute embaixo (te mutando ao fechar). O guard evita religar se reabriu no meio.
        this.time.delayedCall(150, () => {
          if (!this.anyOverlayOpen()) this.input.enabled = true;
        });
      }
    };
    this.input.enabled = true; // limpa estado preso caso um board anterior tenha sido destruído aberto
    if (wasOpen) this.kanban.open(false);
  }

  /** (Re)cria a Central de Senhas ligada à sala atual (rebind em reconexão). Só se o cofre
   *  estiver operável no servidor (VAULT_KEY presente). Espelha o cuidado do setupKanban. */
  private setupVault(room: Room) {
    if (!getVaultEnabled()) return;
    const wasOpen = this.vault?.isOpen() ?? false;
    this.vault?.destroy();
    this.vault = new VaultPanel(room);
    // Mesmo cuidado do kanban: enquanto o overlay do cofre está aberto, desliga o PONTEIRO do
    // Phaser (senão o clique vaza pro canvas — muta o mic / chama alguém). Religa 150ms DEPOIS
    // do fecho, com guard, pra não processar o clique do "✕ Fechar" no botão embaixo.
    this.vault.onOpenChange = (open) => {
      if (open) {
        this.input.enabled = false;
      } else {
        this.time.delayedCall(150, () => {
          if (!this.anyOverlayOpen()) this.input.enabled = true;
        });
      }
    };
    if (wasOpen) this.vault.open();
  }

  /**
   * Algum overlay DOM está aberto? (kanban / cofre / atas). Usado tanto pelo gate de
   * teclado do update() quanto pelos guards de religar o ponteiro: checar só o próprio
   * painel religava o input com OUTRO overlay ainda aberto — clique vazava pro canvas
   * (o bug histórico de "fechei o gestor e me mutei").
   */
  private anyOverlayOpen(): boolean {
    return (this.kanban?.isOpen() ?? false) || (this.vault?.isOpen() ?? false) || (this.atas?.isOpen() ?? false);
  }

  /** Painel "📋 Atas" — mesmo cuidado de input do vault/kanban. */
  private setupAtas(room: Room) {
    if (!getFlags().meetingScribe) return;
    const wasOpen = this.atas?.isOpen() ?? false;
    this.atas?.destroy();
    this.atas = new AtasPanel(room);
    this.atas.onOpenChange = (open) => {
      if (open) {
        this.input.enabled = false;
      } else {
        this.time.delayedCall(150, () => {
          if (!this.anyOverlayOpen()) this.input.enabled = true;
        });
      }
    };
    room.onMessage("atas:list", (m: { atas?: AtaView[] }) => {
      if (this.room !== room) return;
      this.atas?.onList(Array.isArray(m?.atas) ? m.atas : []);
    });
    if (wasOpen) this.atas.open();
  }

  private handleDisconnect(name: string, x: number, y: number) {
    this.room = undefined;
    this.remotes.forEach((r) => {
      r.sprite.destroy();
      r.label.destroy();
      r.ring.destroy();
      r.hand.destroy();
      r.hpBg.destroy();
      r.hpFill.destroy();
    });
    this.remotes.clear();
    this.refreshRoster();
    this.showReconnecting(true);
    this.scheduleReconnect(name, x, y);
  }

  private scheduleReconnect(name: string, x: number, y: number) {
    if (this.leaving || this.dead || this.room || this.reconnecting) return;
    this.reconnecting = true;
    this.time.delayedCall(3000, async () => {
      this.reconnecting = false;
      if (this.leaving || this.room) return;
      try {
        const room = await joinOffice({ name, charId: this.charIndex, x, y, authToken: this.authToken });
        if (this.leaving) {
          try {
            room.leave();
          } catch {
            /* ignore */
          }
          return;
        }
        this.wireRoom(room, name, x, y);
        console.log("[net] reconectado:", room.sessionId);
      } catch {
        this.scheduleReconnect(name, x, y);
      }
    });
  }

  private addRemote(sessionId: string, player: any) {
    ensureCharAnims(this, player.charId);
    const sprite = this.add
      .sprite(player.x, player.y, charKey(player.charId), FRAME.downIdle)
      .setDepth(player.y);
    const label = this.add
      .text(player.x, player.y - 30, player.name, {
        fontFamily: "monospace",
        fontSize: "12px",
        color: "#ffe9b0",
        backgroundColor: "#00000099",
        padding: { x: 4, y: 2 },
      })
      .setOrigin(0.5)
      .setDepth(UI_DEPTH);
    const ring = this.add
      .ellipse(player.x, player.y + 16, 38, 18)
      .setStrokeStyle(3, 0x3aff6a)
      .setVisible(false)
      .setDepth(player.y - 1);
    const hand = this.add
      .text(player.x, player.y - 60, "✋", { fontFamily: "monospace", fontSize: "18px" })
      .setOrigin(0.5)
      .setVisible(false)
      .setDepth(UI_DEPTH);
    const hpBg = this.add
      .rectangle(player.x, player.y - 44, 32, 6, 0x000000, 0.6)
      .setOrigin(0.5)
      .setVisible(false)
      .setDepth(UI_DEPTH);
    const hpFill = this.add
      .rectangle(player.x - 15, player.y - 44, 30, 4, 0x3aff6a)
      .setOrigin(0, 0.5)
      .setVisible(false)
      .setDepth(UI_DEPTH);
    // clicar no nome = chamar essa pessoa
    label.setInteractive({ useHandCursor: true });
    label.on("pointerover", () => label.setColor("#ffd34d"));
    label.on("pointerout", () => label.setColor("#ffe9b0"));
    label.on("pointerdown", () => this.callPlayer(sessionId));
    // corpo de colisão invisível nos PÉS do remoto (imóvel; a posição é seguida no update).
    // Faz o player local esbarrar em quem está por perto (personagem↔personagem).
    const body = this.add.rectangle(player.x, player.y + 18, 22, 14).setVisible(false);
    this.remoteBodies?.add(body);
    const bb = body.body as Phaser.Physics.Arcade.Body | null;
    if (bb) {
      bb.setImmovable(true);
      bb.moves = false; // não é movido pela física; teleportado no update pra seguir o sprite
    }
    // remotos sao mundo: a camera do HUD nao deve desenha-los
    this.uiCam?.ignore([sprite, label, ring, hand, hpBg, hpFill, body]);
    this.remotes.set(sessionId, {
      sprite,
      label,
      ring,
      hand,
      hpBg,
      hpFill,
      body,
      hp: typeof player.hp === "number" ? player.hp : 100,
      dmgAt: 0,
      name: String(player.name ?? ""),
      cosLevel: -1,
    });
  }

  private removeRemote(sessionId: string) {
    const r = this.remotes.get(sessionId);
    if (r) {
      r.sprite.destroy();
      r.label.destroy();
      r.ring.destroy();
      r.hand.destroy();
      r.hpBg.destroy();
      r.hpFill.destroy();
      r.body.destroy();
      this.remotes.delete(sessionId);
    }
  }

  /** Barra de ícones embaixo, no centro. Singleton: sobrevive às reconexões da sala. */
  private setupDock() {
    if (this.dock) return;
    const d = new Dock();
    this.dock = d;
    d.add("voice", "🎙️", "Ativar voz", () => void this.toggleVoice());
    d.add("mic", "⚙️", "Escolher microfone", () => void this.toggleMicMenu());
    d.add("share", "🖥️", "Compartilhar tela", () => void this.toggleShare());
    d.add("hand", "✋", "Levantar a mão (H)", () => this.toggleHand());
    d.add("status", "🟢", "Seu status", () => this.presence?.toggleMenu());
    if (MiniWindow.supported) d.add("mini", "📌", "Janelinha por cima das outras janelas", () => void this.toggleMini());
    d.separator();
    d.add("gestor", "📋", "Gestor de tarefas", () => this.kanban?.toggle());
    if (getVaultEnabled()) d.add("vault", "🔐", "Central de Senhas", () => this.vault?.toggle());
    if (getFlags().meetingScribe) d.add("atas", "📝", "Atas das reuniões", () => this.atas?.toggle());
    if (getFlags().emotes) d.addEmotes(EMOTE_LIST, (e) => this.room?.send("emote", { e }));
    this.updateVoiceBtn();
    this.updateShareBtn();
    this.updateHandBtn();
    this.presence = new Presence({
      send: (type, msg) => this.room?.send(type, msg),
      changed: () => this.updateStatusBtn(),
      toast: (text) => this.showToast(text, "#2f3b4d", 4500),
    });
    this.updateStatusBtn();
    this.mini = new MiniWindow({
      tick: () => {
        if (document.hidden) this.syncMic(); // com a aba escondida o update() para
      },
      me: () => this.sessionId,
      people: () => this.peopleNearMe(),
      mic: () => {
        const { state } = this.voiceState();
        const label = state === "on" ? "🎙️ Transmitindo" : state === "wait" ? "🎙️ Em espera, ninguém perto" : "🔇 Ativar voz";
        return { label, state };
      },
      toggleMic: () => void this.toggleVoice(),
      hand: () => this.handRaised,
      toggleHand: () => this.toggleHand(),
      shared: () => this.voice.selfShareTrack(),
      changed: () => {
        const open = !!this.mini?.isOpen;
        this.dock?.set("mini", open ? "Fechar a janelinha" : "Janelinha por cima das outras janelas", open ? "on" : "idle");
      },
    });
  }

  private dropPresence() {
    this.presence?.destroy();
    this.presence = undefined;
    this.mini?.close();
    this.mini = undefined;
  }

  private updateStatusBtn() {
    const b = this.presence?.button;
    if (b) this.dock?.set("status", b.label, "idle", b.icon);
  }

  private async toggleMini() {
    try {
      await this.mini?.toggle();
    } catch (e) {
      console.warn("[janelinha]", e);
      this.showToast("📌 O navegador não deixou abrir a janelinha.", "#7a2a2a", 3500);
    }
  }

  /** Uma vez só por navegador: oferece os avisos do computador a quem é do time. */
  private offerNotifications() {
    if (!this.authToken || !notifier.supported || notifier.permission !== "default") return;
    if (localStorage.getItem("ev_notifyAsked") || this.callToast || !this.room) return;
    localStorage.setItem("ev_notifyAsked", "1");
    const text = "🔔 Quer que o computador avise quando te chamarem, mesmo com o escritório em outra aba?";
    this.invite(text, "Ativar", () => void notifier.turnOn(), 30_000);
  }

  private async toggleVoice() {
    if (this.voiceBusy) return;
    this.voiceBusy = true;
    try {
      if (!this.voice.connected) {
        this.dock?.set("voice", "Conectando a voz…", "busy");
        await this.voice.connect(this.sessionId, loadSelection().name || "Convidado", this.voiceNonce);
        this.fixVoiceIdentity();
      }
      this.voiceOn = !this.voiceOn;
      await this.voice.setMicEnabled(this.voiceOn);
      this.lastMic = this.voice.micEnabled;
      this.updateVoiceBtn();
    } catch (e) {
      console.warn("[voz] indisponível", e);
      // sem texto no botão, a falha precisa aparecer em algum lugar
      this.dock?.set("voice", "Voz indisponível. Clique pra tentar de novo", "error");
      this.showToast("🎙️ Não consegui ativar a voz. Tente de novo.", "#7a2a2a", 3500);
    } finally {
      this.voiceBusy = false;
    }
  }

  private async toggleShare() {
    if (this.shareBusy) return;
    this.shareBusy = true;
    try {
      if (!this.voice.connected) {
        this.dock?.set("share", "Conectando…", "busy");
        await this.voice.connect(this.sessionId, loadSelection().name || "Convidado", this.voiceNonce);
        this.fixVoiceIdentity();
      }
      if (!this.voice.sharing) {
        // F3: dica de como ter SOM no share (o picker do navegador abre em seguida)
        if (getFlags().shareAudio && !this.shareAudioHintShown) {
          this.shareAudioHintShown = true;
          this.showToast(
            "💡 Pra compartilhar COM SOM: escolha \"Guia do Chrome\" e marque \"Compartilhar áudio da guia\"",
            "#33445a",
            6000,
          );
        }
        await this.voice.startScreenShare();
      } else await this.voice.stopScreenShare();
    } catch (e) {
      console.warn("[share] erro", e);
      this.showToast("🖥️ Não consegui compartilhar a tela. Tente de novo.", "#7a2a2a", 3500);
    }
    this.shareBusy = false;
    this.lastSharing = this.voice.sharing;
    this.updateShareBtn();
  }

  private updateShareBtn() {
    if (this.voice.sharing) this.dock?.set("share", "Parar de compartilhar", "on");
    else this.dock?.set("share", "Compartilhar tela");
  }

  private voiceState(): { label: string; state: DockState } {
    if (!this.voiceOn) return { label: "Ativar voz", state: "off" };
    if (this.voice.micEnabled) return { label: "Voz ativa, transmitindo. Clique pra desligar", state: "on" };
    return { label: "Voz ativa, em espera (ninguém perto). Clique pra desligar", state: "wait" };
  }

  private updateVoiceBtn() {
    const { label, state } = this.voiceState();
    this.dock?.set("voice", label, state);
  }

  private updateMeetingBadge(inMeeting: boolean) {
    if (inMeeting && !this.meetingBadge) {
      this.meetingBadge = this.add
        .text(this.scale.width / 2, 12, "🔒 Sala de Reunião — áudio privado", {
          fontFamily: "monospace",
          fontSize: "14px",
          color: "#ffffff",
          backgroundColor: "#5a1f1fcc",
          padding: { x: 10, y: 6 },
        })
        .setOrigin(0.5, 0)
        .setScrollFactor(0)
        .setDepth(UI_DEPTH);
      this.hudLayer?.add(this.meetingBadge);
    } else if (!inMeeting && this.meetingBadge) {
      this.meetingBadge.destroy();
      this.meetingBadge = undefined;
    }
    if (this.meetingBadge) this.meetingBadge.setPosition(this.scale.width / 2, 12);
  }

  // ---------- F5: clima do escritório (agregado, sem nomes) + chamar reforço ----------

  /** Cria o badge "Clima do Escritório" (DOM) + timer de recálculo. Só com o flag on. */
  private setupClimate() {
    if (!getFlags().climate || this.climateEl) return; // desligado -> sem badge nem nuvem
    const el = document.createElement("div");
    el.style.cssText =
      "position:absolute;top:40px;z-index:8998;display:flex;" + // na horizontal: CSS .ev-climate
      "align-items:center;gap:8px;background:#15131dcc;border:1px solid #3a3550;border-radius:999px;" +
      "padding:5px 12px;font:12px system-ui,Segoe UI;color:#e8e0c8;box-shadow:0 4px 16px #0007;";
    const label = document.createElement("span");
    label.textContent = "☀️ Escritório em dia";
    const btn = document.createElement("button");
    btn.textContent = "🆘 chamar reforço";
    btn.style.cssText =
      "font:11px system-ui;cursor:pointer;border:none;border-radius:999px;background:#b9892a;" +
      "color:#15131d;padding:4px 10px;font-weight:700;";
    btn.onclick = () => this.callBackup();
    noFocus(btn);
    el.className = "ev-climate";
    el.append(label, btn);
    officeRoot().appendChild(el);
    this.climateEl = el;
    this.climateLabel = label;
    this.recomputeClimate();
    this.climateTimer = setInterval(() => this.recomputeClimate(), 3000);
  }

  /** Recalcula o atraso AGREGADO (sem nomes, pro clima) e o MEU atraso (pra nuvem privada). */
  private recomputeClimate() {
    const tasks = (this.room?.state as unknown as { tasks?: { forEach(cb: (t: any) => void): void } })
      ?.tasks;
    // normaliza igual ao servidor (trim+lowercase) — senão a nuvem some por diferença de caixa
    const myId = loadSelection().name.trim().toLowerCase();
    let total = 0;
    let mine = 0;
    tasks?.forEach((t: any) => {
      if (t.archived) return;
      const d = daysToDue(String(t.due || ""), String(t.col), Number(t.blockedMs) || 0);
      if (d !== null && d < 0) {
        total++;
        if (myId && String(t.assignee || "").trim().toLowerCase() === myId) mine++;
      }
    });
    this.myOverdue = mine; // alimenta a nuvem privada (update())
    if (this.climateLabel) {
      this.climateLabel.textContent =
        total === 0
          ? "☀️ Escritório em dia"
          : `🌧️ ${total} ${total === 1 ? "entrega" : "entregas"} pedindo reforço`;
    }
  }

  /** Chama reforço pro time inteiro (cooperação, não culpa) — broadcast via servidor. */
  private callBackup() {
    if (!this.room) return;
    this.room.send("help:call", {});
    this.showToast("🆘 Reforço chamado pro time!", "#b9892a", 1800);
  }

  // ---------- F6: HUD do meu progresso (privado, sem ranking) ----------

  /** Cria o pill discreto do meu progresso (canto inferior-esquerdo). Só com o flag on. */
  private setupProgress() {
    if (!getFlags().progression || this.progressEl) return;
    const el = document.createElement("div");
    el.style.cssText =
      "position:absolute;left:12px;z-index:8998;background:#15131dcc;border:1px solid #3a3550;" +
      "border-radius:10px;padding:7px 11px;font:12px system-ui,Segoe UI;color:#e8e0c8;" +
      "box-shadow:0 4px 16px #0007;min-width:150px;max-width:230px;";
    el.innerHTML = `<div style="opacity:.6">⭐ seu progresso aparece aqui</div>`;
    el.className = "ev-progress"; // `bottom` vem do CSS: sobe quando o escritório está estreito
    officeRoot().appendChild(el);
    this.progressEl = el;
  }

  /**
   * Atualiza o HUD com o progresso vindo do servidor (mensagem privada "progress:self").
   * Todos os valores são NUMÉRICOS (sem string de usuário) — innerHTML aqui é seguro.
   * O "%" é contra a PRÓPRIA média (nunca ranking), e só aparece quando há base; nunca pune.
   */
  private updateProgressHud(v: {
    level: number;
    xpInLevel: number;
    xpToNext: number;
    weekPE: number;
    baseline: number;
    pct: number;
    delivered: number;
  }) {
    this.setupProgress();
    if (!this.progressEl) return;
    const barPct = v.xpToNext > 0 ? Math.min(100, Math.round((v.xpInLevel / v.xpToNext) * 100)) : 100;
    const next = v.xpToNext > 0 ? `${v.xpInLevel}/${v.xpToNext} XP` : "nível máximo ⭐";
    const base =
      v.baseline > 0 ? `📈 ${v.pct}% da sua média` : `${v.weekPE} PE esta semana`;
    this.progressEl.innerHTML =
      `<div style="font-weight:700;margin-bottom:3px;">⭐ Nível ${v.level} ` +
      `<span style="opacity:.6;font-weight:400">· ${v.delivered} entregas</span></div>` +
      `<div style="height:6px;background:#2a2636;border-radius:99px;overflow:hidden;margin:3px 0;">` +
      `<div style="height:100%;width:${barPct}%;background:#ffd36b;"></div></div>` +
      `<div style="opacity:.85;font-size:11px;">${next} · ${base}</div>`;
  }

  private refreshRoster() {
    const state = this.room?.state as unknown as
      | { players?: { forEach(cb: (p: any, id: string) => void): void } }
      | undefined;
    const players: Array<{ id: string; name: string; hand: boolean; icon: string }> = [];
    const meetings = this.meetingZones();
    // `state.players` pode ainda nao existir logo apos entrar (1o sync nao chegou).
    if (state?.players) {
      state.players.forEach((p: any, id: string) => {
        const hand = id === this.sessionId ? this.handRaised : !!p.handRaised;
        players.push({ id, name: String(p.name), hand, icon: this.rosterIcon(id, p, meetings) });
      });
    }
    // cabecalho (o texto sai do fitHud, no fim: depende do numero de linhas e da largura)
    if (!this.rosterHeader) {
      this.rosterHeader = this.add
        .text(12, 44, "", {
          fontFamily: "monospace",
          fontSize: "12px",
          color: "#e8e0c8",
          backgroundColor: "#000000aa",
          padding: { x: 8, y: 5 },
        })
        .setScrollFactor(0)
        .setDepth(UI_DEPTH);
      this.hudLayer?.add(this.rosterHeader);
    }
    // uma linha clicavel por pessoa (clicar = chamar; ✋ = mao levantada)
    this.rosterRows.forEach((t) => t.destroy());
    this.rosterRows = [];
    let y = 70;
    for (const pl of players) {
      const me = pl.id === this.sessionId;
      const hand = `${pl.icon ? `${pl.icon} ` : ""}${pl.hand ? "✋ " : ""}`;
      const txt = me ? `» ${hand}${pl.name} (você)` : `📣 ${hand}${pl.name}`;
      const row = this.add
        .text(14, y, txt, {
          fontFamily: "monospace",
          fontSize: "12px",
          color: me ? "#9fe6b0" : "#e8e0c8",
          backgroundColor: "#000000aa",
          padding: { x: 6, y: 3 },
        })
        .setScrollFactor(0)
        .setDepth(UI_DEPTH);
      this.hudLayer?.add(row);
      if (!me) {
        row.setInteractive({ useHandCursor: true });
        row.on("pointerover", () => row.setColor("#ffd34d"));
        row.on("pointerout", () => row.setColor("#e8e0c8"));
        row.on("pointerdown", () => {
          // tela compartilhada em TELA CHEIA cobre o escritório, mas o Phaser ouve o
          // clique na janela: sem isto, clicar no vídeo chamava quem está "atrás" dele.
          if (document.fullscreenElement) return;
          this.openPersonMenu(pl.id, pl.name);
        });
      }
      this.rosterRows.push(row);
      y += 22;
    }
    this.fitHud();
  }

  /** Salas de reunião com duas pessoas ou mais. */
  private meetingZones(): Set<number> {
    const count = new Map<number, number>();
    const add = (x: number, y: number) => {
      const z = zoneAt(x, y);
      if (z >= 0) count.set(z, (count.get(z) ?? 0) + 1);
    };
    add(this.player.x, this.player.y);
    const state = this.room?.state as unknown as { players?: { get(id: string): any } } | undefined;
    this.remotes.forEach((_r, sid) => {
      const p = state?.players?.get(sid);
      if (p) add(p.x, p.y);
    });
    return new Set([...count].filter(([, n]) => n > 1).map(([z]) => z));
  }

  /** Status da pessoa na lista; sem status, 👥 se está em reunião. */
  private rosterIcon(id: string, p: Seen & { x: number; y: number }, meetings: Set<number>): string {
    const me = id === this.sessionId;
    const icon = statusIcon(me ? (this.presence?.mine ?? {}) : p);
    const z = me ? zoneAt(this.player.x, this.player.y) : zoneAt(p.x, p.y);
    return icon || (meetings.has(z) ? "👥" : "");
  }

  /** Nome flutuante: status, título do nível e, embaixo, o recado. */
  private setTag(label: Phaser.GameObjects.Text, name: string, level: unknown, p: Seen) {
    const title = getFlags().cosmetics && typeof level === "number" ? cosmeticTitle(level) : "";
    const icon = statusIcon(p);
    const note = String(p.statusText ?? "");
    const text = `${icon ? `${icon} ` : ""}${title}${name}${note ? `\n${note.length > 28 ? `${note.slice(0, 27)}…` : note}` : ""}`;
    if (label.text === text) return;
    // duas linhas crescem pra cima, sem cobrir a cabeça
    label.setAlign("center").setText(text).setOrigin(0.5, note ? 0.72 : 0.5);
  }

  private showReconnecting(on: boolean) {
    if (on && !this.reconnectBadge) {
      this.reconnectBadge = this.add
        .text(this.scale.width / 2, this.scale.height - 112, "🔌 Reconectando…", {
          fontFamily: "monospace",
          fontSize: "14px",
          color: "#ffffff",
          backgroundColor: "#7a5a1fcc",
          padding: { x: 10, y: 6 },
        })
        .setOrigin(0.5, 1)
        .setScrollFactor(0)
        .setDepth(UI_DEPTH);
      this.hudLayer?.add(this.reconnectBadge);
    } else if (!on && this.reconnectBadge) {
      this.reconnectBadge.destroy();
      this.reconnectBadge = undefined;
    }
    if (this.reconnectBadge) {
      this.reconnectBadge.setPosition(this.scale.width / 2, this.scale.height - 112);
    }
  }

  // ---------- camera de HUD + zoom ----------

  /**
   * O mundo fica na camera principal (com zoom no scroll). O HUD vai numa
   * camera propria (uiCam), que nunca aplica zoom — assim os botoes/labels
   * fixos nao incham nem encolhem. Os nomes flutuantes seguem o mundo.
   */
  private setupUiCameraAndZoom(initialHud: Phaser.GameObjects.GameObject[]) {
    const layer = this.add.layer().setDepth(UI_DEPTH);
    initialHud.forEach((o) => layer.add(o));
    this.hudLayer = layer;

    const ui = this.cameras.add(0, 0, this.scale.width, this.scale.height);
    this.uiCam = ui;
    this.cameras.main.ignore(layer); // principal nao desenha o HUD
    const layerObj = layer as unknown as Phaser.GameObjects.GameObject;
    const world = this.children.list.filter((o) => o !== layerObj);
    ui.ignore(world); // HUD nao desenha o mundo

    this.input.on(
      Phaser.Input.Events.POINTER_WHEEL,
      (_p: Phaser.Input.Pointer, _o: Phaser.GameObjects.GameObject[], _dx: number, dy: number) => {
        const cam = this.cameras.main;
        const next = dy > 0 ? cam.zoom * 0.9 : cam.zoom / 0.9;
        this.setCamZoom(next);
      },
    );

    this.onResizeRef = (g: Phaser.Structs.Size) => {
      ui.setSize(g.width, g.height);
      this.fitHud();
    };
    this.scale.on(Phaser.Scale.Events.RESIZE, this.onResizeRef);
  }

  /** Escritório estreito (dividido com uma tela): some com a dica e encurta o cabeçalho. */
  private fitHud() {
    if (!this.isTouch) this.instr?.setVisible(this.scale.width >= HUD_NARROW);
    this.rosterHeader?.setText(this.rosterTitle());
  }

  private rosterTitle(): string {
    const n = `👥 Online: ${this.rosterRows.length}`;
    return this.scale.width >= HUD_NARROW ? `${n}  ·  clique num nome pra chamar` : n;
  }

  /** Zoom com limites; numa coluna estreita dá pra afastar até caber o mapa na largura. */
  private setCamZoom(z: number) {
    this.cameras.main.setZoom(Phaser.Math.Clamp(z, Math.min(0.6, this.scale.width / (COLS * T)), 2.2));
  }

  // ---------- controles de toque (joystick + fogo + pinça) ----------

  private setupTouchControls() {
    if (!this.isTouch) return;
    this.input.addPointer(2); // multitouch: joystick + 2o dedo (pinça)
    const W = this.scale.width;
    const H = this.scale.height;
    const r = this.joyR;

    this.joyBase = this.add
      .circle(22 + r, H - 22 - r, r, 0xffffff, 0.1)
      .setStrokeStyle(2, 0xffffff, 0.35)
      .setScrollFactor(0)
      .setDepth(UI_DEPTH)
      .setVisible(false);
    this.joyThumb = this.add
      .circle(22 + r, H - 22 - r, r * 0.44, 0xffd36b, 0.5)
      .setStrokeStyle(2, 0xffd36b, 0.9)
      .setScrollFactor(0)
      .setDepth(UI_DEPTH + 1)
      .setVisible(false);
    this.hudLayer?.add(this.joyBase);
    this.hudLayer?.add(this.joyThumb);

    // botão de fogo (substitui o ESPAÇO no celular)
    this.fireBtn = this.add
      .text(W - 22, H - 22, "🔥", { fontSize: "40px" })
      .setOrigin(1, 1)
      .setScrollFactor(0)
      .setDepth(UI_DEPTH + 1)
      .setInteractive({ useHandCursor: true });
    this.hudLayer?.add(this.fireBtn);
    this.fireBtn.on(
      "pointerdown",
      (_p: Phaser.Input.Pointer, _x: number, _y: number, ev?: Phaser.Types.Input.EventData) => {
        ev?.stopPropagation();
        this.castFireball();
      },
    );

    this.input.on("pointerdown", this.onTouchDown, this);
    this.input.on("pointermove", this.onTouchMove, this);
    this.input.on("pointerup", this.onTouchUp, this);
    this.input.on("pointerupoutside", this.onTouchUp, this);
  }

  private onTouchDown(p: Phaser.Input.Pointer) {
    // só ativa o joystick no canto inferior-esquerdo (longe dos botões/roster/fogo)
    if (this.joyId !== -1 || !this.joyBase) return;
    if (p.x > this.scale.width * 0.55 || p.y < this.scale.height * 0.4) return;
    this.joyId = p.id;
    this.joyBase.setPosition(p.x, p.y).setVisible(true);
    this.joyThumb?.setPosition(p.x, p.y).setVisible(true);
  }

  private onTouchMove(p: Phaser.Input.Pointer) {
    if (p.id !== this.joyId || !this.joyBase) return;
    const dx = p.x - this.joyBase.x;
    const dy = p.y - this.joyBase.y;
    const d = Math.hypot(dx, dy) || 1;
    const clamped = Math.min(d, this.joyR);
    const nx = dx / d;
    const ny = dy / d;
    this.joyThumb?.setPosition(this.joyBase.x + nx * clamped, this.joyBase.y + ny * clamped);
    this.joyVec = { x: (nx * clamped) / this.joyR, y: (ny * clamped) / this.joyR };
  }

  private onTouchUp(p: Phaser.Input.Pointer) {
    if (p.id !== this.joyId) return;
    this.joyId = -1;
    this.joyVec = { x: 0, y: 0 };
    this.joyBase?.setVisible(false);
    this.joyThumb?.setVisible(false);
  }

  /** Pinça de 2 dedos = zoom (equivalente ao scroll no desktop). */
  private handlePinch() {
    const pts = [this.input.pointer1, this.input.pointer2].filter(
      (p) => p && p.isDown && p.id !== this.joyId,
    );
    if (pts.length < 2) {
      this.pinchPrev = 0;
      return;
    }
    const dist = Phaser.Math.Distance.Between(pts[0].x, pts[0].y, pts[1].x, pts[1].y);
    if (this.pinchPrev > 0 && dist > 0) {
      const cam = this.cameras.main;
      this.setCamZoom((cam.zoom * dist) / this.pinchPrev);
    }
    this.pinchPrev = dist;
  }

  // ---------- selecao de microfone ----------

  /** Alterna "mao levantada" e avisa o servidor (todos veem). */
  private toggleHand() {
    this.handRaised = !this.handRaised;
    this.room?.send("hand", { raised: this.handRaised });
    this.updateHandBtn();
  }

  private updateHandBtn() {
    if (this.handRaised) this.dock?.set("hand", "Baixar a mão (H)", "on");
    else this.dock?.set("hand", "Levantar a mão (H)");
  }

  private async toggleMicMenu() {
    if (this.micMenu) {
      this.micMenu.remove();
      this.micMenu = undefined;
      return;
    }
    const mics = await this.voice.listMics();
    if (this.micMenu) return; // corrida: outro clique ja abriu
    const menu = document.createElement("div");
    menu.style.cssText =
      "position:absolute;bottom:112px;left:50%;transform:translateX(-50%);z-index:9999;background:#15131d;" +
      "border:2px solid #5a4a2a;border-radius:10px;padding:8px;min-width:240px;" +
      "max-width:calc(100% - 16px);max-height:50vh;overflow-y:auto;font:13px monospace;color:#f0e6c8;box-shadow:0 6px 24px #000c;";
    const title = document.createElement("div");
    title.textContent = "🎙️ Escolha o microfone";
    title.style.cssText = "margin-bottom:6px;color:#9fe6b0;";
    menu.appendChild(title);
    const current = this.voice.getMicDeviceId();
    if (!mics.length) {
      const empty = document.createElement("div");
      empty.textContent = "Ative a voz para liberar a lista de microfones.";
      empty.style.cssText = "opacity:.7;padding:4px;";
      menu.appendChild(empty);
    }
    for (const m of mics) {
      const sel = m.deviceId === current || (!current && m.deviceId === "default");
      const row = document.createElement("div");
      row.textContent = (sel ? "● " : "○ ") + m.label;
      row.style.cssText =
        "padding:6px 8px;border-radius:6px;cursor:pointer;white-space:nowrap;" +
        "overflow:hidden;text-overflow:ellipsis;" +
        (sel ? "background:#2a7a3a;" : "");
      row.onmouseenter = () => {
        if (!sel) row.style.background = "#2a2636";
      };
      row.onmouseleave = () => {
        if (!sel) row.style.background = "";
      };
      row.onclick = () => {
        void this.voice.setMicDevice(m.deviceId);
        this.micMenu?.remove();
        this.micMenu = undefined;
        this.dock?.set("mic", `Microfone: ${m.label}`);
      };
      menu.appendChild(row);
    }
    officeRoot().appendChild(menu);
    this.micMenu = menu;
  }

  // ---------- chamar alguem ----------

  private callPlayer(sid: string) {
    if (!this.room || sid === this.sessionId) return;
    this.room.send("call", { to: sid });
    this.showToast("📣 Chamando…", "#33445a", 1400);
  }

  private personMenu?: HTMLDivElement;
  private personMenuClose?: () => void;

  /** Menu ao clicar num nome do roster: Chamar (avisa) ou Ir até (me teleporto). */
  private openPersonMenu(sid: string, name: string) {
    if (!this.room || sid === this.sessionId) return;
    this.personMenuClose?.(); // fecha o anterior DE VERDADE (tira o listener tambem)
    const box = document.createElement("div");
    box.style.cssText =
      "position:absolute;left:16px;top:118px;z-index:10000;background:#15131d;" +
      "border:2px solid #caa44a;border-radius:12px;padding:10px 12px;min-width:190px;" +
      "font:13px monospace;color:#f0e6c8;box-shadow:0 8px 30px #000d;";
    const title = document.createElement("div");
    title.textContent = name;
    title.style.cssText =
      "font-weight:bold;margin-bottom:8px;max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    const close = () => {
      box.remove();
      if (this.personMenu === box) this.personMenu = undefined;
      this.personMenuClose = undefined;
      document.removeEventListener("pointerdown", onOutside, true);
    };
    const mkBtn = (label: string, bg: string, fn: () => void) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.style.cssText =
        "display:block;width:100%;text-align:left;font:13px monospace;cursor:pointer;" +
        `background:${bg};color:#fff;border:none;border-radius:8px;padding:8px 10px;margin-bottom:6px;`;
      b.onclick = () => {
        fn();
        close();
      };
      return b;
    };
    const seen = (this.room.state as any).players?.get(sid) as Seen | undefined;
    box.appendChild(title);
    if (seen && statusLine(seen)) {
      const st = document.createElement("div");
      st.textContent = `${statusIcon(seen)} ${statusLine(seen)}`.trim();
      st.style.cssText = "margin:-4px 0 8px;font-size:12px;color:#cfc7e6;max-width:230px;";
      box.appendChild(st);
    }
    const call = mkBtn("📣 Chamar", "#33445a", () => this.callPlayer(sid));
    const go = mkBtn("🏃 Ir até ele", "#2a7a3a", () => this.goToPlayer(sid));
    const cancel = mkBtn("✕ Cancelar", "#3a3340", () => {});
    box.append(call, go, cancel);
    officeRoot().appendChild(box);
    this.personMenu = box;
    this.personMenuClose = close;
    const onOutside = (e: PointerEvent) => {
      if (!box.contains(e.target as Node)) close();
    };
    setTimeout(() => document.addEventListener("pointerdown", onOutside, true), 0);
  }

  /** Teleporta o meu personagem pra perto do alvo (troca de andar se necessario). */
  private goToPlayer(sid: string) {
    const state = this.room?.state as unknown as
      | { players?: { get(id: string): { x: number; y: number } | undefined } }
      | undefined;
    const tp = state?.players?.get(sid);
    if (!tp) return;
    const f = floorOfY(tp.y);
    if (f !== this.currentFloor) {
      this.currentFloor = f;
      this.applyFloor(f);
    }
    this.teleportNear(tp.x, tp.y);
  }

  private onCalled(m: { name: string; x: number; y: number; quiet?: boolean }) {
    this.ring(`📣 ${m.name} está te chamando!`, "call", "🏃 Ir até", () => this.teleportNear(m.x, m.y), 20_000);
  }

  /** Chama a atenção onde a pessoa estiver: tela, som, janelinha e aviso do computador. */
  private ring(text: string, tag: string, okLabel: string, onOk: () => void, ms: number) {
    const quiet = !!this.presence?.busy;
    if (!quiet) this.playBeep();
    this.invite(text, okLabel, onOk, ms);
    this.mini?.alert(text, okLabel, () => {
      this.callToast?.remove();
      this.callToast = undefined;
      onOk();
    }, ms);
    notifier.push(text, tag, quiet);
  }

  /** Convite com ação ("Ir até", "Entrar na daily"). Um por vez: o novo substitui o anterior. */
  private invite(text: string, okLabel: string, onOk: () => void, ms: number) {
    this.callToast?.remove();
    const box = document.createElement("div");
    box.style.cssText =
      "position:fixed;left:50%;bottom:120px;transform:translateX(-50%);z-index:10000;" +
      "background:#15131d;border:2px solid #caa44a;border-radius:12px;padding:12px 16px;" +
      "font:14px monospace;color:#f0e6c8;box-shadow:0 8px 30px #000d;text-align:center;";
    const msg = document.createElement("div");
    msg.textContent = text;
    msg.style.cssText = "margin-bottom:10px;";
    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:8px;justify-content:center;";
    const go = document.createElement("button");
    go.textContent = okLabel;
    go.style.cssText =
      "font:14px monospace;cursor:pointer;background:#2a7a3a;color:#fff;border:none;" +
      "border-radius:8px;padding:7px 14px;";
    const dismiss = document.createElement("button");
    dismiss.textContent = "Dispensar";
    dismiss.style.cssText =
      "font:14px monospace;cursor:pointer;background:#3a3340;color:#ddd;border:none;" +
      "border-radius:8px;padding:7px 14px;";
    const close = () => {
      box.remove();
      if (this.callToast !== box) return;
      this.callToast = undefined;
      this.mini?.clearAlert();
    };
    go.onclick = () => {
      onOk();
      close();
    };
    dismiss.onclick = close;
    actions.append(go, dismiss);
    box.append(msg, actions);
    document.body.appendChild(box);
    this.callToast = box;
    this.time.delayedCall(ms, close);
  }

  private teleportNear(x: number, y: number) {
    const margin = T;
    const tx = Phaser.Math.Clamp(x + 44, margin, COLS * T - margin);
    const ty = Phaser.Math.Clamp(y, margin, ROWS * T - margin);
    this.player.setPosition(tx, ty);
    this.nameLabel.setPosition(tx, ty - 30);
    this.cameras.main.centerOn(tx, ty);
    this.room?.send("move", {
      x: Math.round(tx),
      y: Math.round(ty),
      dir: this.lastDir,
      moving: false,
    });
  }

  private showToast(text: string, bg: string, ms: number) {
    const t = document.createElement("div");
    t.textContent = text;
    t.style.cssText =
      // z-index ACIMA do kanban (10000) e dos modais (10052): o toast de erro de entrega
      // aparece com o board aberto — que é exatamente onde a entrega acontece (review final)
      "position:fixed;left:50%;bottom:120px;transform:translateX(-50%);z-index:10090;" +
      `background:${bg};color:#fff;font:14px monospace;padding:8px 14px;border-radius:8px;` +
      "box-shadow:0 6px 24px #000a;pointer-events:none;";
    document.body.appendChild(t);
    this.time.delayedCall(ms, () => t.remove());
  }

  private playBeep() {
    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.type = "sine";
      const t0 = ctx.currentTime;
      osc.frequency.setValueAtTime(880, t0);
      osc.frequency.setValueAtTime(660, t0 + 0.12);
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.4);
      osc.start(t0);
      osc.stop(t0 + 0.42);
      osc.onended = () => void ctx.close();
    } catch {
      /* sem audio disponivel */
    }
  }

  /** Beep curto e suave (grave) — usado quando alguem perto levanta a mao. */
  private playHandBeep() {
    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.type = "sine";
      const t0 = ctx.currentTime;
      osc.frequency.setValueAtTime(523, t0); // do5 — discreto, tipo Meet/Gather
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.1, t0 + 0.02); // baixo
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.3);
      osc.start(t0);
      osc.stop(t0 + 0.32);
      osc.onended = () => void ctx.close();
    } catch {
      /* sem audio disponivel */
    }
  }

  // ---------- bola de fogo (espaco) ----------

  private castFireball() {
    if (this.dead) return;
    const now = this.time.now;
    if (now - this.lastFire < 500) return; // cooldown
    this.lastFire = now;
    // "pulo": esticada rapida do boneco
    this.tweens.add({
      targets: this.player,
      scaleY: 1.22,
      scaleX: 0.9,
      duration: 110,
      yoyo: true,
      ease: "Quad.out",
    });
    const x = this.player.x;
    const y = this.player.y;
    const dir = this.lastDir;
    this.spawnFireball(x, y, dir, true); // fromMe: a minha bola detecta o acerto e reporta o dano
    this.room?.send("fireball", { x: Math.round(x), y: Math.round(y), dir });
  }

  /** Orbe de fogo que voa 5 quadrados na direcao encarada e explode (no 1o alvo, se fromMe). */
  private spawnFireball(x: number, y: number, dir: number, fromMe = false) {
    const dx = dir === 2 ? -1 : dir === 3 ? 1 : 0;
    const dy = dir === 0 ? 1 : dir === 1 ? -1 : 0;
    const dist = 5 * T;
    const D = 9600; // acima de tudo no mundo (inclusive da escuridao da cripta)
    const glow = this.add
      .ellipse(x, y, 34, 34, 0xff6a2a, 0.5)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDepth(D - 1);
    const orb = this.add.ellipse(x, y, 18, 18, 0xff8a2e).setStrokeStyle(2, 0xffd27a).setDepth(D);
    const core = this.add.ellipse(x, y, 9, 9, 0xfff3a0).setDepth(D + 1);
    const trail = this.add
      .particles(x, y, "flameDot", {
        speed: 0,
        scale: { start: 0.5, end: 0 },
        alpha: { start: 0.8, end: 0 },
        lifespan: 280,
        frequency: 18,
        tint: [0xfff3a0, 0xffb24d, 0xff6a2a],
        blendMode: "ADD",
      })
      .setDepth(D - 2);
    this.uiCam?.ignore([glow, orb, core, trail]);
    const tx = x + dx * dist;
    const ty = y + dy * dist;
    let done = false;
    const finish = (ex: number, ey: number) => {
      if (done) return;
      done = true;
      tween.stop();
      trail.stop();
      glow.destroy();
      orb.destroy();
      core.destroy();
      this.time.delayedCall(320, () => trail.destroy());
      this.explodeAt(ex, ey);
    };
    const tween = this.tweens.add({
      targets: [glow, orb, core, trail],
      x: tx,
      y: ty,
      duration: 360,
      ease: "Linear",
      onUpdate: () => {
        if (!fromMe || done) return;
        // quem lancou detecta o acerto (so nos remotos do MESMO andar, que estao visiveis)
        for (const [sid, r] of this.remotes) {
          if (!r.sprite.visible) continue;
          if (Math.hypot(orb.x - r.sprite.x, orb.y - r.sprite.y) < 24) {
            this.room?.send("hit", { target: sid });
            finish(orb.x, orb.y);
            return;
          }
        }
      },
      onComplete: () => finish(tx, ty),
    });
  }

  private explodeAt(x: number, y: number) {
    const D = 9600;
    const ring = this.add.ellipse(x, y, 14, 14, 0x000000, 0).setStrokeStyle(4, 0xffb24d).setDepth(D);
    this.uiCam?.ignore(ring);
    this.tweens.add({
      targets: ring,
      scaleX: 6,
      scaleY: 6,
      alpha: { from: 0.9, to: 0 },
      duration: 380,
      ease: "Quad.out",
      onComplete: () => ring.destroy(),
    });
    const burst = this.add
      .particles(x, y, "flameDot", {
        speed: { min: 60, max: 190 },
        angle: { min: 0, max: 360 },
        scale: { start: 0.7, end: 0 },
        alpha: { start: 1, end: 0 },
        lifespan: { min: 280, max: 560 },
        tint: [0xfff3a0, 0xffb24d, 0xff6a2a],
        blendMode: "ADD",
        emitting: false,
      })
      .setDepth(D + 1);
    this.uiCam?.ignore(burst);
    burst.explode(26);
    this.time.delayedCall(650, () => burst.destroy());
  }

  /**
   * F8 — celebração da entrega (juice). Burst VERDE/DOURADO subindo (cura/conquista),
   * distinto do laranja do combate. Reusa as partículas flameDot. Efêmero, sem feed/spam.
   */
  private celebrateBurst(x: number, y: number) {
    const D = 9600;
    const ring = this.add
      .ellipse(x, y - 16, 16, 16, 0x000000, 0)
      .setStrokeStyle(4, 0x6ee7a0)
      .setDepth(D);
    this.uiCam?.ignore(ring);
    this.tweens.add({
      targets: ring,
      scaleX: 5,
      scaleY: 5,
      alpha: { from: 0.9, to: 0 },
      duration: 480,
      ease: "Quad.out",
      onComplete: () => ring.destroy(),
    });
    const burst = this.add
      .particles(x, y - 16, "flameDot", {
        speedY: { min: -150, max: -40 }, // sobe (sensação de cura/conquista)
        speedX: { min: -60, max: 60 },
        scale: { start: 0.6, end: 0 },
        alpha: { start: 1, end: 0 },
        lifespan: { min: 500, max: 900 },
        tint: [0x6ee7a0, 0xffe39a, 0xfff3a0], // verde + dourado
        blendMode: "ADD",
        emitting: false,
      })
      .setDepth(D + 1);
    this.uiCam?.ignore(burst);
    burst.explode(22);
    this.time.delayedCall(950, () => burst.destroy());
  }

  // ---------- HP / dano / morte ----------

  private updateHpBar(
    bg: Phaser.GameObjects.Rectangle,
    fill: Phaser.GameObjects.Rectangle,
    x: number,
    y: number,
    hp: number,
    maxHp: number,
    dmgAt: number,
    now: number,
    baseVis: boolean,
  ) {
    const show = baseVis && dmgAt > 0 && now - dmgAt < 60000; // some 1min apos o ultimo dano
    bg.setVisible(show);
    fill.setVisible(show);
    if (!show) return;
    // F7: barra agora e hp/maxHp (maxHp 100..120 por nivel). Cor pela PROPORCAO.
    const max = maxHp > 0 ? maxHp : 100;
    const ratio = Math.max(0, Math.min(1, hp / max));
    bg.setPosition(x, y);
    fill.setPosition(x - 15, y).setScale(ratio, 1);
    fill.setFillStyle(ratio > 0.5 ? 0x3aff6a : ratio > 0.2 ? 0xffcc3a : 0xff4a4a);
  }

  private onDied() {
    if (this.dead) return;
    this.dead = true;
    this.voice.disconnect();
    try {
      this.room?.leave();
    } catch {
      /* ignore */
    }
    this.room = undefined;
    this.kanban?.close(); // fecha o board (se aberto) — libera o teclado/overlay
    this.vault?.close(true); // fecha o cofre (se aberto) — libera o teclado/overlay e limpa senhas
    const ov = document.createElement("div");
    ov.style.cssText =
      "position:fixed;inset:0;z-index:10001;display:flex;flex-direction:column;" +
      "align-items:center;justify-content:center;gap:18px;background:#0a0008ee;" +
      "color:#fff;font-family:monospace;text-align:center;padding:20px;";
    const t = document.createElement("div");
    t.style.cssText = "font-size:44px;";
    t.textContent = "💀 Você morreu!";
    const sub = document.createElement("div");
    sub.style.cssText = "font-size:15px;opacity:.85;";
    sub.textContent = "Uma bola de fogo te derrubou. Volte com a vida cheia.";
    const btn = document.createElement("button");
    btn.textContent = "↻ Voltar ao escritório";
    btn.style.cssText =
      "font:16px monospace;cursor:pointer;background:#2a7a3a;color:#fff;border:none;" +
      "border-radius:10px;padding:12px 22px;";
    btn.onclick = () => location.reload();
    ov.append(t, sub, btn);
    document.body.appendChild(ov);
    this.deathOverlay = ov;
  }

  // ---------- decoracao helpers ----------

  private addDesk(d: Rect) {
    const x = d.c * T + (d.w * T) / 2;
    const y = d.r * T + (d.h * T) / 2;
    const w = d.w * T - 6;
    const h = d.h * T - 6;
    const base = this.add.rectangle(x, y, w, h, 0x5a3a1e).setStrokeStyle(2, 0x281709).setDepth(y);
    this.add.rectangle(x, y - 2, w - 8, h - 12, 0x7a5230).setDepth(y);
    this.physics.add.existing(base, true);
    this.obstacles.push(base);
  }

  private addChair(d: Rect) {
    const x = d.c * T + (d.w * T) / 2;
    const y = d.r * T + d.h * T + 12;
    this.add.rectangle(x, y, 16, 14, 0x4a3018).setStrokeStyle(1, 0x281709).setDepth(y);
    this.add.rectangle(x, y + 6, 16, 4, 0x33220f).setDepth(y);
  }

  private addRoundTable(x: number, y: number, w: number, h: number) {
    const tbl = this.add.ellipse(x, y, w, h, 0x5a3a1e).setStrokeStyle(2, 0x281709).setDepth(y);
    this.add.ellipse(x, y - 2, w - 14, h - 14, 0x7a5230).setDepth(y);
    this.physics.add.existing(tbl, true);
    (tbl.body as Phaser.Physics.Arcade.StaticBody).setSize(w * 0.85, h * 0.85);
    this.obstacles.push(tbl);
  }

  /**
   * NE — "O Núcleo": pilar de energia neon (ciano+violeta) sobre base de pedra, no lugar
   * da mesa de reunião. Símbolo central da nova fase. Mantém a colisão que a mesa tinha.
   * Tudo programático; criado dentro do buildFloorInto, então a uiCam já ignora.
   */
  private addNucleo(x: number, y: number) {
    const CY = 0x6ee7ff;
    const VI = 0x9a7bff;
    // brilho no chão (halos translúcidos, ADD)
    const halo = this.add
      .ellipse(x, y, 150, 150, CY, 0.1)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDepth(0.5);
    this.add.ellipse(x, y, 96, 90, VI, 0.1).setBlendMode(Phaser.BlendModes.ADD).setDepth(0.5);
    // anéis no piso (um expande e some em loop)
    const ring = this.add.ellipse(x, y + 8, 96, 30).setStrokeStyle(2, CY, 0.5).setDepth(0.45);
    this.add.ellipse(x, y + 8, 70, 22).setStrokeStyle(1, CY, 0.28).setDepth(0.45);
    // base de pedra/metal
    this.add.ellipse(x, y + 6, 66, 24, 0x23202e).setStrokeStyle(2, 0x4a4660).setDepth(y);
    this.add.ellipse(x, y + 2, 50, 17, 0x16141f).setStrokeStyle(1, 0x3a3650).setDepth(y);
    // coluna de energia (sobe da base)
    const colTop = y - 92;
    const colY = (y + 2 + colTop) / 2;
    const colH = y + 2 - colTop;
    this.add.rectangle(x, colY, 26, colH, CY, 0.3).setBlendMode(Phaser.BlendModes.ADD).setDepth(y + 1);
    this.add.rectangle(x, colY, 14, colH, CY, 0.85).setDepth(y + 1);
    this.add.rectangle(x, colY, 6, colH, 0xeaffff).setDepth(y + 2);
    // orbe no topo
    const orb = this.add.ellipse(x, colTop, 28, 28, CY).setBlendMode(Phaser.BlendModes.ADD).setDepth(y + 2);
    this.add.ellipse(x, colTop, 14, 14, 0xeaffff).setDepth(y + 3);
    // pulsações
    this.tweens.add({
      targets: [halo, orb],
      alpha: { from: 0.7, to: 1 },
      scaleX: { from: 0.94, to: 1.08 },
      scaleY: { from: 0.94, to: 1.08 },
      duration: 1100,
      yoyo: true,
      repeat: -1,
      ease: "Sine.inOut",
    });
    this.tweens.add({
      targets: ring,
      scaleX: { from: 0.85, to: 1.2 },
      scaleY: { from: 0.85, to: 1.2 },
      alpha: { from: 0.5, to: 0 },
      duration: 1900,
      repeat: -1,
      ease: "Quad.out",
    });
    // partículas de energia subindo
    this.add
      .particles(x, y - 2, "flameDot", {
        x: { min: -10, max: 10 },
        y: { min: -6, max: 6 },
        speedY: { min: -70, max: -34 },
        scale: { start: 0.4, end: 0 },
        alpha: { start: 0.9, end: 0 },
        lifespan: { min: 700, max: 1200 },
        frequency: 90,
        quantity: 1,
        tint: [CY, VI, 0xeaffff],
        blendMode: "ADD",
      })
      .setDepth(y + 3);
    // colisão (como a mesa redonda tinha)
    const hb = this.add.rectangle(x, y, 92, 52).setVisible(false);
    this.physics.add.existing(hb, true);
    this.obstacles.push(hb);
  }

  private addProp(c: number, r: number, key: string) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    const img = this.add.image(x, y, key).setDepth(y);
    this.physics.add.existing(img, true);
    (img.body as Phaser.Physics.Arcade.StaticBody).setSize(T * 0.7, T * 0.6);
    this.obstacles.push(img);
  }

  private addBarrel(c: number, r: number) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    const e = this.add.ellipse(x, y, 22, 22, 0x6b4a2a).setStrokeStyle(2, 0x3a2614).setDepth(y);
    this.add.ellipse(x, y, 15, 15).setStrokeStyle(1, 0x3a2614, 0.7).setDepth(y);
    this.add.ellipse(x, y, 8, 8, 0x553a1f).setDepth(y);
    this.physics.add.existing(e, true);
    (e.body as Phaser.Physics.Arcade.StaticBody).setSize(20, 20);
    this.obstacles.push(e);
  }

  private addChest(c: number, r: number) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    this.add.rectangle(x, y + 3, 24, 14, 0x5a3a1e).setStrokeStyle(2, 0x281709).setDepth(y);
    this.add.rectangle(x, y - 5, 24, 9, 0x6b4a2a).setStrokeStyle(2, 0x281709).setDepth(y);
    this.add.rectangle(x, y, 24, 4, 0xcaa44a).setDepth(y);
    this.add.rectangle(x, y, 6, 6, 0xcaa44a).setStrokeStyle(1, 0x6b4a2a).setDepth(y);
    const hb = this.add.rectangle(x, y, 22, 18).setVisible(false);
    this.physics.add.existing(hb, true);
    this.obstacles.push(hb);
  }

  private addBrazier(c: number, r: number, pal: Flame = FLAME_ORANGE) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    this.add.rectangle(x, y + 9, 8, 8, 0x2e2620).setDepth(y);
    this.add.ellipse(x, y, 22, 12, 0x55555f).setStrokeStyle(2, 0x33333a).setDepth(y);
    const hb = this.add.rectangle(x, y, 16, 12).setVisible(false);
    this.physics.add.existing(hb, true);
    this.obstacles.push(hb);
    const glow = this.add
      .image(x, y - 2, "flameDot")
      .setScale(3)
      .setTint(pal.glow)
      .setAlpha(0.35)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDepth(y + 1);
    this.tweens.add({
      targets: glow,
      alpha: { from: 0.25, to: 0.45 },
      scale: { from: 2.8, to: 3.4 },
      duration: 700,
      yoyo: true,
      repeat: -1,
      ease: "Sine.inOut",
    });
    this.add
      .particles(x, y - 4, "flameDot", {
        speedY: { min: -50, max: -26 },
        speedX: { min: -7, max: 7 },
        scale: { start: 0.5, end: 0 },
        alpha: { start: 0.9, end: 0 },
        lifespan: { min: 350, max: 600 },
        frequency: 40,
        quantity: 1,
        tint: pal.tints,
        blendMode: "ADD",
      })
      .setDepth(y + 2);
  }

  private addRug(cx: number, cy: number, w: number, h: number, fill: number) {
    this.add.rectangle(cx, cy, w, h, fill, 0.92).setStrokeStyle(3, 0x9a7b2a).setDepth(0.4);
    this.add.rectangle(cx, cy, w - 12, h - 12).setStrokeStyle(1, 0x9a7b2a, 0.55).setDepth(0.4);
    this.add
      .rectangle(cx, cy, Math.min(w, h) * 0.32, Math.min(w, h) * 0.32, 0x9a7b2a, 0.22)
      .setAngle(45)
      .setDepth(0.4);
  }

  private addBanner(c: number, color: number, oy = 0) {
    const x = c * T + T / 2;
    const yTop = oy * T + T * 0.85;
    const h = 34;
    this.add.rectangle(x, yTop + h / 2, 18, h, color).setStrokeStyle(1, 0x000000, 0.3).setDepth(2);
    this.add.rectangle(x, yTop + h / 2, 4, h, 0xcaa44a).setDepth(2);
    this.add.triangle(x, yTop + h, -9, 0, 9, 0, 0, 10, color).setDepth(2);
    this.add.rectangle(x, yTop + 12, 7, 7, 0xe8d8a0).setAngle(45).setDepth(2);
  }

  private addWallDecor([c, r, key]: Decor) {
    let x = c * T + T / 2;
    let y = r * T + T / 2;
    if (r === 0 || r === DIV1) y += T * 0.5 + 2; // pendurado virado pra dentro do andar
    else if (r === ROWS - 1 || r === DIV2) y -= T * 0.5 + 2;
    if (c === 0) x += T * 0.5 + 2;
    else if (c === COLS - 1) x -= T * 0.5 + 2;
    this.add.image(x, y, key).setDepth(2).setScale(0.95);
  }

  private addTorch(c: number, r: number, pal: Flame = FLAME_ORANGE) {
    let x = c * T + T / 2;
    let y = r * T + T / 2;
    if (r === 0 || r === DIV1) y += T * 0.6;
    else if (r === ROWS - 1 || r === DIV2) y -= T * 0.6;
    if (c === 0) x += T * 0.6;
    else if (c === COLS - 1) x -= T * 0.6;

    this.add.rectangle(x, y + 9, 4, 13, 0x3a2a1a).setDepth(2);
    const glow = this.add
      .image(x, y, "flameDot")
      .setScale(2.6)
      .setTint(pal.glow)
      .setAlpha(0.3)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDepth(2);
    this.tweens.add({
      targets: glow,
      alpha: { from: 0.22, to: 0.38 },
      scale: { from: 2.4, to: 3.0 },
      duration: 700,
      yoyo: true,
      repeat: -1,
      ease: "Sine.inOut",
    });
    this.add
      .particles(x, y - 4, "flameDot", {
        speedY: { min: -42, max: -20 },
        speedX: { min: -6, max: 6 },
        scale: { start: 0.38, end: 0 },
        alpha: { start: 0.85, end: 0 },
        lifespan: { min: 300, max: 520 },
        frequency: 55,
        quantity: 1,
        tint: pal.tints,
        blendMode: "ADD",
      })
      .setDepth(3);
  }

  private addRoomLabel(text: string, x: number, y: number) {
    this.add
      .text(x, y, text, {
        fontFamily: "monospace",
        fontSize: "12px",
        color: "#e8d8a0",
        backgroundColor: "#00000066",
        padding: { x: 4, y: 2 },
      })
      .setOrigin(0.5)
      .setDepth(0.6);
  }

  private makeFlameTexture() {
    if (this.textures.exists("flameDot")) return;
    const g = this.make.graphics({ x: 0, y: 0 }, false);
    for (let i = 8; i > 0; i--) {
      g.fillStyle(0xffffff, (i / 8) * 0.18);
      g.fillCircle(16, 16, i * 2);
    }
    g.generateTexture("flameDot", 32, 32);
    g.destroy();
  }

  /** Textura radial branca (centro solido -> borda transparente) usada como "luz". */
  private makeLightTexture(key: string, size: number) {
    if (this.textures.exists(key)) return;
    const g = this.make.graphics({ x: 0, y: 0 }, false);
    const R = size / 2;
    const steps = 16;
    for (let i = steps; i >= 1; i--) {
      g.fillStyle(0xffffff, 0.11);
      g.fillCircle(R, R, (i / steps) * R);
    }
    g.fillStyle(0xffffff, 1);
    g.fillCircle(R, R, R * 0.5); // nucleo solido revela bem o centro
    g.generateTexture(key, size, size);
    g.destroy();
  }

  // ---------- andar: escritorio (deslocado por oy) ----------

  private buildOfficeDecor(oy: number) {
    const o = oy * T;
    this.addRug(4.7 * T, 3.4 * T + o, 7.2 * T, 5 * T, 0x5a1f1f);
    this.addRug(15.5 * T, 18.4 * T + o, 5 * T, 3 * T, 0x1f2f5a);

    const desks: Rect[] = [
      { c: 13, r: oy + 4, w: 3, h: 1 },
      { c: 18, r: oy + 4, w: 3, h: 1 },
      { c: 13, r: oy + 9, w: 3, h: 1 },
      { c: 18, r: oy + 9, w: 3, h: 1 },
      { c: 23, r: oy + 6, w: 2, h: 1 },
      { c: 22, r: oy + 13, w: 3, h: 1 },
      { c: 13, r: oy + 14, w: 3, h: 1 },
      { c: 13, r: oy + 18, w: 3, h: 1 },
    ];
    for (const d of desks) {
      this.addChair(d);
      this.addDesk(d);
    }
    if (getFlags().novaEra) this.addNucleo(4.7 * T, 3.4 * T + o); // NE: O Núcleo (substitui a mesa de reunião)
    else this.addRoundTable(4.7 * T, 3.4 * T + o, 3.4 * T, 2.2 * T);

    const decor: Decor[] = [
      [12, oy, "w_long_sword1"],
      [14, oy, "s_kite_shield1"],
      [16, oy, "w_battle_axe1"],
      [18, oy, "s_tower_shield1"],
      [20, oy, "w_war_axe1"],
      [22, oy, "s_buckler1"],
      [24, oy, "w_morningstar1"],
      [0, oy + 11, "w_broad_axe1"],
      [0, oy + 15, "s_kite_shield1"],
      [COLS - 1, oy + 9, "w_mace1"],
      [COLS - 1, oy + 13, "s_tower_shield1"],
      [2, oy + 7, "s_buckler1"],
      [6, oy + 7, "w_scimitar1"],
    ];
    for (const d of decor) this.addWallDecor(d);

    this.addBanner(8, 0x7a1f2a, oy);
    this.addBanner(11, 0x1f3a7a, oy);
    this.addBanner(28, 0x2a5a2a, oy);

    this.addProp(11, oy + 11, "column");
    this.addProp(11, oy + 16, "column2");
    this.addProp(26, oy + 6, "column");
    this.addProp(26, oy + 16, "column2");
    this.addProp(2, oy + 8, "statue_sword");
    this.addProp(6, oy + 8, "statue_axe");
    this.addProp(4, oy + 16, "statue_dragon");
    this.addProp(27, oy + 3, "statue_angel");
    this.addProp(18, oy + 18, "fountain");

    this.addBarrel(26, oy + 18);
    this.addBarrel(27, oy + 18);
    this.addBarrel(26, oy + 19);
    this.addChest(24, oy + 19);

    this.addBrazier(12, oy + 20);
    this.addBrazier(18, oy + 20);
    for (const c of [5, 21, 26]) this.addTorch(c, oy);
    this.addTorch(0, oy + 5);
    this.addTorch(0, oy + 16);
    this.addTorch(COLS - 1, oy + 5);
    this.addTorch(COLS - 1, oy + 16);
    this.addTorch(9, oy + 3);
    this.addTorch(9, oy + 6);

    this.addRoomLabel("Sala de Reunião", 4.7 * T, (5.5 + oy) * T);
    this.addRoomLabel("Área de Trabalho", 18.5 * T, (11 + oy) * T);
    this.addStaircase(16, oy + 2, true, "▲ Praia", 16, 13); // sobe pra praia
    this.addStaircase(16, oy + 17, false, "▼ Cripta", 16, 42); // desce pra cripta
  }

  // ---------- andar: praia ensolarada (topo) ----------

  private buildBeach() {
    const oceanTop = 1 * T;
    const oceanH = 3.5 * T;
    // agua DCSS animada (profunda no topo, rasa na orla; frames alternam)
    const deepH = 2 * T;
    const deep = this.add.tileSprite(0, oceanTop, W, deepH, "water_deep").setOrigin(0).setDepth(0.3);
    const shallow = this.add
      .tileSprite(0, oceanTop + deepH, W, oceanH - deepH, "water_shallow")
      .setOrigin(0)
      .setDepth(0.3);
    let wf = 0;
    this.time.addEvent({
      delay: 520,
      loop: true,
      callback: () => {
        wf ^= 1;
        deep.setTexture(wf ? "water_deep2" : "water_deep");
        shallow.setTexture(wf ? "water_shallow2" : "water_shallow");
      },
    });
    // reflexo do sol na agua
    this.add
      .ellipse(W - 4 * T, oceanTop + oceanH * 0.55, 6.5 * T, oceanH * 0.8, 0xffffff, 0.14)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDepth(0.32);
    // cintilancia do sol na agua
    this.add
      .particles(0, 0, "flameDot", {
        x: { min: 0, max: W },
        y: { min: oceanTop + 6, max: oceanTop + oceanH - 8 },
        scale: { start: 0.2, end: 0 },
        alpha: { start: 0.9, end: 0 },
        lifespan: 1100,
        frequency: 90,
        quantity: 1,
        tint: 0xffffff,
        blendMode: "ADD",
      })
      .setDepth(0.34);
    // espuma da orla
    this.add.rectangle(0, oceanTop + oceanH, W, 7, 0xffffff, 0.6).setOrigin(0).setDepth(0.35);
    // colisao: nao entra no mar
    const sea = this.add.rectangle(W / 2, oceanTop + oceanH / 2, W, oceanH, 0x000000, 0).setDepth(0);
    this.physics.add.existing(sea, true);
    this.obstacles.push(sea);

    this.addSun(W - 4 * T, 2.6 * T);

    // variacao na areia (manchas de outros tiles)
    const sandVar = ["sand2", "sand3", "sand4"];
    for (let i = 0; i < 18; i++) {
      const c = 1 + Math.floor(Math.random() * (COLS - 2));
      const rr = 5 + Math.floor(Math.random() * (OY - 6));
      this.add.image(c * T + T / 2, rr * T + T / 2, sandVar[i % 3]).setDepth(0.05);
    }

    const palms: Array<[number, number]> = [
      [3, 7],
      [7, 9],
      [12, 11],
      [20, 12],
      [24, 8],
      [26, 13],
      [5, 14],
    ];
    for (const [c, r] of palms) this.addPalm(c, r);

    this.addUmbrella(10, 13, 0xe23b3b);
    this.addUmbrella(18, 10, 0x2a8ae2);
    this.addBeachTowel(14, 14, 0xffd23b);

    const stars: Array<[number, number]> = [
      [15, 16],
      [9, 12],
      [22, 15],
      [6, 11],
    ];
    for (const [c, r] of stars) this.addStarfish(c, r);

    // NE: O Cristal da Guilda — canto inferior-esquerdo, diagonal oposta ao sol (topo-direito)
    if (getFlags().novaEra) this.addGuildCrystal(3 * T, 12.4 * T);

    // glints de sol flutuando pela areia (vida/movimento)
    this.add
      .particles(0, 0, "flameDot", {
        x: { min: T, max: W - T },
        y: { min: oceanTop + oceanH, max: OY * T - T / 2 },
        speedY: { min: -12, max: -4 },
        speedX: { min: -5, max: 5 },
        scale: { start: 0.13, end: 0 },
        alpha: { start: 0.75, end: 0 },
        lifespan: 2400,
        frequency: 200,
        quantity: 1,
        tint: [0xfff6c8, 0xffffff],
        blendMode: "ADD",
      })
      .setDepth(0.9);
    // luz quente do dia (gradiente: mais forte no topo, perto do sol)
    for (let i = 0; i < 4; i++) {
      this.add
        .rectangle(0, (i * OY * T) / 4, W, (OY * T) / 4 + 1, 0xfff2c0, 0.08 - i * 0.017)
        .setOrigin(0)
        .setBlendMode(Phaser.BlendModes.ADD)
        .setDepth(0.95);
    }

    this.addRoomLabel("☀️ Praia ensolarada", 15 * T, 8 * T);
    this.addStaircase(16, 14, false, "▼ Escritório", 16, 20); // desce pro escritorio
  }

  private addSun(x: number, y: number) {
    const halo = this.add
      .ellipse(x, y, 230, 230, 0xffe27a, 0.22)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDepth(0.5);
    this.add
      .ellipse(x, y, 130, 130, 0xffe9a0, 0.5)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDepth(0.5);
    for (let i = 0; i < 6; i++) {
      this.add
        .rectangle(x, y, 7, 270, 0xffe9a0, 0.4)
        .setAngle(i * 30)
        .setBlendMode(Phaser.BlendModes.ADD)
        .setDepth(0.45);
    }
    this.add.ellipse(x, y, 76, 76, 0xfff4c2).setDepth(0.6);
    this.tweens.add({
      targets: halo,
      scale: { from: 0.9, to: 1.12 },
      alpha: { from: 0.16, to: 0.3 },
      duration: 2400,
      yoyo: true,
      repeat: -1,
      ease: "Sine.inOut",
    });
  }

  /**
   * NE — "O Cristal da Guilda": cristal arcano facetado (ciano+violeta) na areia, no canto
   * oposto ao sol. Brilho frio contrastando o calor dourado do sol. Só visual por enquanto
   * (reatividade ao XP do time fica pra depois). Criado no buildBeach (andar 0).
   * Triângulos com setOrigin(0,0) => pontos renderizam exatamente em (x+px, y+py).
   */
  private addGuildCrystal(x: number, y: number) {
    const CY = 0x6ee7ff;
    const VI = 0x9a7bff;
    const tri = (pts: number[], color: number, depth: number) =>
      this.add.triangle(x, y, pts[0], pts[1], pts[2], pts[3], pts[4], pts[5], color).setOrigin(0, 0).setDepth(depth);
    // poça de luz na areia + halo (ADD)
    this.add.ellipse(x, y + 28, 110, 26, CY, 0.18).setBlendMode(Phaser.BlendModes.ADD).setDepth(0.9);
    const halo = this.add
      .ellipse(x, y - 6, 150, 150, VI, 0.08)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDepth(0.92);
    // base de cristal escura
    this.add.ellipse(x, y + 28, 48, 14, 0x2a2440).setStrokeStyle(2, 0x4a4070).setDepth(y + 28);
    // facetas (topo em -58, base em +28)
    tri([0, -58, -24, -8, -3, 28], 0x3ac6ff, y + 1).setStrokeStyle(1, 0xcde9ff, 0.5); // esquerda (ciano)
    tri([0, -58, 24, -8, 3, 28], 0x7b6ef0, y + 1).setStrokeStyle(1, 0xcde9ff, 0.5); // direita (violeta)
    tri([0, -58, -7, 28, 7, 28], 0x9be9ff, y + 2); // centro (claro)
    tri([0, -58, -3, -8, 3, -8], 0xeaffff, y + 3); // aresta de brilho
    // núcleo brilhante (pulsa)
    const core = this.add
      .ellipse(x, y - 8, 14, 34, 0xeaffff, 0.8)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDepth(y + 2);
    // shards flutuando ao redor
    const shardPos: Array<[number, number, number]> = [
      [-40, -16, 8],
      [44, -2, 7],
      [-28, -44, 6],
    ];
    for (const [dx, dy, s] of shardPos) {
      const sh = this.add
        .triangle(x + dx, y + dy, 0, -s, -s * 0.7, s * 0.6, s * 0.7, s * 0.6, s % 2 ? CY : VI)
        .setOrigin(0, 0)
        .setDepth(y + 1);
      this.tweens.add({
        targets: sh,
        y: { from: y + dy - 4, to: y + dy + 4 },
        angle: { from: -14, to: 14 },
        duration: 2200 + s * 130,
        yoyo: true,
        repeat: -1,
        ease: "Sine.inOut",
      });
    }
    // pulsação do brilho
    this.tweens.add({
      targets: [halo, core],
      alpha: { from: 0.55, to: 1 },
      scaleX: { from: 0.9, to: 1.1 },
      scaleY: { from: 0.9, to: 1.1 },
      duration: 1600,
      yoyo: true,
      repeat: -1,
      ease: "Sine.inOut",
    });
    // faíscas subindo
    this.add
      .particles(x, y - 10, "flameDot", {
        x: { min: -16, max: 16 },
        y: { min: -28, max: 10 },
        speedY: { min: -34, max: -10 },
        scale: { start: 0.28, end: 0 },
        alpha: { start: 0.9, end: 0 },
        lifespan: { min: 900, max: 1500 },
        frequency: 150,
        quantity: 1,
        tint: [CY, VI, 0xeaffff],
        blendMode: "ADD",
      })
      .setDepth(y + 3);
    // colisão leve (monumento)
    const hb = this.add.rectangle(x, y + 16, 44, 26).setVisible(false);
    this.physics.add.existing(hb, true);
    this.obstacles.push(hb);
  }

  private addPalm(c: number, r: number) {
    const x = c * T + T / 2;
    const base = r * T + T / 2 + 8;
    for (let i = 0; i < 5; i++) {
      this.add
        .rectangle(x + i * 2, base - i * 9, 8 - i * 0.5, 11, 0x9a6a3a)
        .setStrokeStyle(1, 0x5a3a1e)
        .setDepth(base);
    }
    const topx = x + 10;
    const topy = base - 46;
    const frondCols = [0x2e8b3a, 0x37a847, 0x227a30];
    const angs = [-150, -110, -70, -30, 20, 60];
    for (let i = 0; i < angs.length; i++) {
      const a = (angs[i] * Math.PI) / 180;
      const frond = this.add
        .ellipse(topx + Math.cos(a) * 18, topy + Math.sin(a) * 18, 42, 13, frondCols[i % 3])
        .setAngle(angs[i])
        .setDepth(base + 1);
      this.tweens.add({
        targets: frond,
        angle: { from: angs[i] - 3, to: angs[i] + 3 },
        duration: 1800 + i * 120,
        yoyo: true,
        repeat: -1,
        ease: "Sine.inOut",
      });
    }
    this.add.ellipse(topx - 4, topy + 5, 9, 9, 0x6b4a2a).setStrokeStyle(1, 0x3a2614).setDepth(base + 2);
    this.add.ellipse(topx + 6, topy + 6, 9, 9, 0x6b4a2a).setStrokeStyle(1, 0x3a2614).setDepth(base + 2);
    this.add.ellipse(x + 4, base + 8, 36, 11, 0x000000, 0.14).setDepth(base - 1);
  }

  private addUmbrella(c: number, r: number, color: number) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    const R = 26;
    const oct = (rr: number): Array<[number, number]> => {
      const pts: Array<[number, number]> = [];
      for (let i = 0; i < 8; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 4;
        pts.push([x + Math.cos(a) * rr, y + Math.sin(a) * rr]);
      }
      return pts;
    };
    this.add.ellipse(x, y + 5, 2 * R, R * 0.85, 0x000000, 0.12).setDepth(y - 1); // sombra
    const g = this.add.graphics().setDepth(y);
    const rings = 5;
    for (let k = rings; k >= 1; k--) {
      g.fillStyle(k % 2 ? color : 0xffffff, 1); // aneis concentricos cor/branco
      g.beginPath();
      const pts = oct((R * k) / rings);
      g.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
      g.closePath();
      g.fillPath();
    }
    g.lineStyle(1, 0x000000, 0.15); // gomos
    for (let i = 0; i < 8; i++) {
      const a = -Math.PI / 2 + (i * Math.PI) / 4;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + Math.cos(a) * R, y + Math.sin(a) * R);
      g.strokePath();
    }
    this.add.ellipse(x, y, 5, 5, 0x8a7a5a).setDepth(y + 0.1); // ponta central
  }

  private addBeachTowel(c: number, r: number, color: number) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    this.add.rectangle(x, y, 2 * T, 1.3 * T, color, 0.95).setStrokeStyle(2, 0xffffff, 0.7).setDepth(0.4);
    this.add.rectangle(x, y, 2 * T - 10, 1.3 * T - 10).setStrokeStyle(1, 0xffffff, 0.45).setDepth(0.4);
  }

  private addStarfish(c: number, r: number) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    const col = 0xe8843b;
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2 - Math.PI / 2;
      this.add
        .ellipse(x + Math.cos(a) * 7, y + Math.sin(a) * 7, 6, 13, col)
        .setAngle((a * 180) / Math.PI + 90)
        .setStrokeStyle(1, 0x9a4a1e)
        .setDepth(y);
    }
    this.add.ellipse(x, y, 9, 9, col).setStrokeStyle(1, 0x9a4a1e).setDepth(y);
  }

  // ---------- andar: cripta amaldicoada (baixo) ----------

  private buildCrypt() {
    const cy = CRYPT_Y0;
    const top = cy * T;
    const ch = (ROWS - cy) * T;
    // bruma + brilhos amaldicoados
    this.add.rectangle(0, top, W, ch, 0x05040a, 0.4).setOrigin(0).setDepth(0.2);
    for (const [gx, gy, gc] of [
      [6, 4, 0x1f8a4a],
      [23, 7, 0x5a2a8a],
      [14, 13, 0x2a5a8a],
    ] as Array<[number, number, number]>) {
      this.add
        .ellipse(gx * T, top + gy * T, 200, 140, gc, 0.14)
        .setBlendMode(Phaser.BlendModes.ADD)
        .setDepth(0.25);
    }
    // pentagramas (marcacoes de ritual no chao)
    this.addPentagram(9 * T, top + 7 * T, 46);
    this.addPentagram(23 * T, top + 12 * T, 40);
    // ritual: altar do deus da morte + dragao esqueletico (centro)
    this.addMon("altar_death", 9, cy + 7, 1.7);
    this.addMon("m_bone_dragon", 15, cy + 9, 2.6);
    // liches, esqueletos, mumia e carrasco
    this.addMon("m_lich", 7, cy + 6, 1.4);
    this.addMon("m_ancient_lich", 11, cy + 6, 1.4);
    this.addMon("m_skeletal_warrior", 21, cy + 12, 1.4);
    this.addMon("m_mummy", 25, cy + 12, 1.4);
    this.addMon("m_skeletal_warrior", 12, cy + 15, 1.3);
    this.addMon("m_executioner", 27, cy + 15, 1.5);
    // ceifador
    this.addMon("m_reaper", 24, cy + 5, 1.8);
    // caveiras flutuantes
    this.addMon("m_curse_skull", 5, cy + 11, 1.2, true);
    this.addMon("m_laughing_skull", 27, cy + 4, 1.2, true);
    this.addMon("m_curse_skull", 18, cy + 3, 1.1, true);
    // fantasmas que pairam
    this.addMon("m_wraith", 8, cy + 4, 1.4, true);
    this.addMon("m_phantom", 22, cy + 10, 1.4, true);
    this.addMon("m_eidolon", 14, cy + 4, 1.4, true);
    // lapides + ossos
    this.addTombstone(4, cy + 5);
    this.addTombstone(28, cy + 9);
    this.addTombstone(8, cy + 16);
    this.addBonePile(20, cy + 13);
    this.addBonePile(11, cy + 9);
    // tochas + braseiros verdes (fontes de luz)
    this.addTorch(0, cy + 4, FLAME_GREEN);
    this.addTorch(COLS - 1, cy + 4, FLAME_GREEN);
    this.addTorch(0, cy + 12, FLAME_GREEN);
    this.addTorch(COLS - 1, cy + 12, FLAME_GREEN);
    this.addBrazier(11, ROWS - 3, FLAME_GREEN);
    this.addBrazier(19, ROWS - 3, FLAME_GREEN);

    this.addRoomLabel("💀 Cripta Amaldiçoada", 7 * T, (cy + 2) * T);
    this.addStaircase(16, cy + 2, true, "▲ Escritório", 16, 32);

    // luzes (tochas/braseiros) que o sistema de escuridao revela
    const lt = (c: number, r: number) => {
      const x =
        c === 0
          ? T * 0.5 + T * 0.6
          : c === COLS - 1
            ? (COLS - 1) * T + T / 2 - T * 0.6
            : c * T + T / 2;
      this.cryptLights.push({ x, y: r * T + T / 2 });
    };
    lt(0, cy + 4);
    lt(COLS - 1, cy + 4);
    lt(0, cy + 12);
    lt(COLS - 1, cy + 12);
    this.cryptLights.push({ x: 11 * T + T / 2, y: (ROWS - 3) * T + T / 2 });
    this.cryptLights.push({ x: 19 * T + T / 2, y: (ROWS - 3) * T + T / 2 });

    // NE: a cripta "ascende" — gadgets eletrônicos modernos jogados pela cripta. Cada um
    // vira fonte de luz (brilha no escuro). A escuridão geral também clareia (ver update/applyFloor).
    if (getFlags().novaEra) {
      const gads: Array<[number, number, string]> = [
        [5, cy + 9, "laptop"],
        [25, cy + 7, "server"],
        [13, cy + 11, "holo"],
        [19, cy + 6, "drone"],
        [10, cy + 15, "phone"],
        [27, cy + 11, "panel"],
      ];
      for (const [c, r, kind] of gads) {
        this.addCryptGadget(c, r, kind);
        this.cryptLights.push({ x: c * T + T / 2, y: r * T + T / 2 });
      }
    }
    this.darkRT = this.add.renderTexture(0, 0, W, H).setOrigin(0).setDepth(9500);
  }

  /** NE — gadget eletrônico moderno "jogado" na cripta (brilha ciano no escuro). */
  private addCryptGadget(c: number, r: number, kind: string) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    const CY = 0x37e0ff;
    const SCR = 0x0a3a4a;
    this.add.ellipse(x, y, 60, 46, CY, 0.1).setBlendMode(Phaser.BlendModes.ADD).setDepth(y + 1);
    if (kind === "laptop") {
      this.add.rectangle(x, y + 7, 30, 4, 0x1b2733).setDepth(y);
      this.add.rectangle(x, y - 4, 28, 18, 0x101720).setStrokeStyle(1, 0x2b3a4a).setDepth(y);
      this.add.rectangle(x, y - 4, 23, 13, SCR).setDepth(y);
      this.add.rectangle(x, y - 4, 23, 13, CY, 0.5).setDepth(y);
    } else if (kind === "server") {
      this.add.rectangle(x, y, 22, 34, 0x161c26).setStrokeStyle(1, 0x2b3a4a).setDepth(y);
      const leds = [0x37ff9e, CY, 0xffd23b];
      for (let i = 0; i < 3; i++) this.add.ellipse(x - 5, y - 10 + i * 9, 4, 4, leds[i]).setDepth(y + 1);
      this.add.rectangle(x + 4, y - 10, 8, 2, 0x2a3a4a).setDepth(y);
      this.add.rectangle(x + 4, y - 1, 8, 2, 0x2a3a4a).setDepth(y);
    } else if (kind === "holo") {
      this.add.ellipse(x, y + 8, 26, 7, CY, 0.4).setBlendMode(Phaser.BlendModes.ADD).setDepth(y);
      this.add
        .triangle(x, y, 0, -22, -16, 8, 16, 8, CY, 0.22)
        .setOrigin(0, 0)
        .setBlendMode(Phaser.BlendModes.ADD)
        .setDepth(y + 1);
      this.add.ellipse(x, y - 8, 18, 6).setStrokeStyle(1, 0x7df0ff, 0.7).setDepth(y + 1);
      this.add.ellipse(x, y - 16, 11, 4).setStrokeStyle(1, 0x7df0ff, 0.6).setDepth(y + 1);
      this.add.rectangle(x, y + 9, 14, 4, 0x1b2733).setDepth(y);
    } else if (kind === "drone") {
      this.add.rectangle(x - 12, y - 6, 12, 2, 0x2a3a4a).setDepth(y);
      this.add.rectangle(x + 12, y - 6, 12, 2, 0x2a3a4a).setDepth(y);
      this.add.ellipse(x - 16, y - 6, 9, 3, CY, 0.3).setDepth(y);
      this.add.ellipse(x + 16, y - 6, 9, 3, CY, 0.3).setDepth(y);
      this.add.rectangle(x, y, 16, 8, 0x161c26).setStrokeStyle(1, 0x2b3a4a).setDepth(y);
      this.add.ellipse(x, y + 1, 5, 5, CY, 0.85).setDepth(y + 1);
    } else if (kind === "phone") {
      this.add.rectangle(x, y, 12, 22, 0x101720).setStrokeStyle(1, 0x2b3a4a).setAngle(18).setDepth(y);
      this.add.rectangle(x, y, 9, 17, SCR).setAngle(18).setDepth(y);
      this.add.rectangle(x, y, 9, 17, CY, 0.45).setAngle(18).setDepth(y);
    } else {
      this.add.rectangle(x, y, 34, 22, 0x101720).setStrokeStyle(1, 0x2b3a4a).setDepth(y);
      this.add.rectangle(x, y, 28, 16, SCR).setDepth(y);
      this.add.rectangle(x - 6, y - 3, 14, 2, CY, 0.8).setDepth(y + 1);
      this.add.rectangle(x - 3, y + 2, 18, 2, CY, 0.5).setDepth(y + 1);
    }
  }

  /** Textura do andar na versão da época. Sem tema, ou se a arte não baixou, é a de sempre. */
  private themed(base: string): string {
    const alt = `${base}_${getFlags().theme}`;
    return this.textures.exists(alt) ? alt : base;
  }

  /**
   * Enfeites da época que são OBJETOS do mundo, não parte do fundo pintado: ficam no y-sort (você
   * passa atrás deles) e têm colisão no pé, então ninguém atravessa o Papai Noel como se fosse
   * tapete. Posições escolhidas em cima do mapa de colisão (COLLISION): chão livre, sem fechar
   * passagem.
   */
  private buildThemeProps() {
    const { theme } = getFlags();
    if (theme) this.makeGlowTexture();
    if (theme === "natal") {
      this.buildFloorInto(0, () => {
        // trenó estacionado na neve, renas atreladas à frente e o Papai Noel ao lado
        this.addThemeProp("natal_treno", 15.5, 10, 96, 26);
        this.addThemeProp("natal_rena", 18.3, 10, 30, 14, 0);
        this.addThemeProp("natal_rena", 20, 10, 30, 14, 600);
        this.addThemeProp("natal_noel", 12.8, 10, 24, 16, 1100);
      });
      this.buildFloorInto(1, () => {
        // salão aberto, fora das salas de reunião (a azul só começa na linha 30) e longe das portas
        this.addThemeProp("natal_arvore", 6, 27, 38, 18);
        this.addThemeGlow(6, 27);
      });
      this.buildFloorInto(2, () => this.addThemeProp("natal_grinch", 23, 52, 28, 16, 300));
    }
    if (theme === "anonovo") {
      this.buildFloorInto(0, () => {
        this.addThemeProp("anonovo_fogos", 15.5, 5, 40, 14);
        this.addThemeProp("anonovo_champanhe", 12.8, 10, 54, 18);
        this.addThemeGlow(12.8, 10, 0.5);
        this.addYear(18.5 * T, 11 * T, true);
      });
      this.buildFloorInto(1, () => {
        this.addThemeProp("anonovo_champanhe", 6, 27, 54, 18);
        this.addThemeGlow(6, 27);
        this.addYear(12 * T, OY * T + 124, false); // pendurado na estante do salão
      });
      this.buildFloorInto(2, () => {
        this.addThemeProp("anonovo_esqueleto", 23, 52, 26, 14, 300);
        this.addThemeProp("anonovo_esqueleto", 20.8, 52, 26, 14, 1000)?.setFlipX(true); // brindando
      });
      this.startFireworks();
    }
  }

  /**
   * Um enfeite: ancorado pelo PÉ (origin 0.5,1) na base do tile, profundidade pela linha do chão
   * (y-sort) e colisão menor que o desenho, só na base, como nos túmulos da cripta.
   */
  private addThemeProp(key: string, c: number, r: number, hbW: number, hbH: number, sway = -1) {
    if (!this.textures.exists(key)) return; // asset faltou: ignora em silêncio
    const x = c * T + T / 2;
    const yBase = (r + 1) * T;
    const img = this.add.image(x, yBase, key).setOrigin(0.5, 1).setDepth(yBase);
    // respiro sutil (2px) pra não parecer adesivo colado no chão
    if (sway >= 0) this.bob(img, 2, 1400, sway);
    this.addBlock(x, yBase, hbW, hbH);
    return img;
  }

  private bob(img: Phaser.GameObjects.Image, px: number, duration: number, delay: number) {
    this.tweens.add({ targets: img, y: img.y - px, duration, delay, yoyo: true, repeat: -1, ease: "Sine.inOut" });
  }

  /** Colisão invisível apoiada na linha do chão. */
  private addBlock(x: number, yBase: number, w: number, h: number) {
    const hb = this.add.rectangle(x, yBase - h / 2, w, h).setVisible(false);
    this.physics.add.existing(hb, true);
    this.obstacles.push(hb);
  }

  /** Luz de borda suave. A "lightSmall" tem miolo duro, feito pra abrir buraco no escuro da cripta. */
  private makeGlowTexture() {
    if (this.textures.exists("softGlow")) return;
    const tex = this.textures.createCanvas("softGlow", 192, 192);
    if (!tex) return;
    const g = tex.context.createRadialGradient(96, 96, 0, 96, 96, 96);
    g.addColorStop(0, "rgba(255,255,255,0.9)");
    g.addColorStop(0.4, "rgba(255,255,255,0.35)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    tex.context.fillStyle = g;
    tex.context.fillRect(0, 0, 192, 192);
    tex.refresh();
  }

  /** Brilho dourado pulsante atrás de um enfeite. `power` menor onde o chão já é claro. */
  private addThemeGlow(c: number, r: number, power = 1) {
    const light = this.add
      .image(c * T + T / 2, (r + 1) * T - 40, "softGlow")
      .setBlendMode(Phaser.BlendModes.ADD)
      .setTint(0xffc04d)
      .setDepth((r + 1) * T - 1);
    this.tweens.add({
      targets: light,
      alpha: { from: 0.35 * power, to: 0.75 * power },
      duration: 1800,
      yoyo: true,
      repeat: -1,
      ease: "Sine.inOut",
    });
  }

  /** O ano em balões dourados: em pé no chão (com cordinha e colisão) ou pendurado na parede. */
  private addYear(x: number, yBase: number, standing: boolean) {
    if (!this.textures.exists("anonovo_numeros")) return;
    const now = new Date();
    const year = String(now.getFullYear() + (now.getMonth() === 11 ? 1 : 0)); // em dezembro, o que vem
    const y = standing ? yBase - 28 : yBase;
    const strings = this.add.graphics().setDepth(yBase - 1).lineStyle(1, 0xf0dca0, 0.8);
    [...year].forEach((digit, i) => {
      const dx = x + (i - 1.5) * 28;
      if (standing) strings.lineBetween(dx, y - 4, x + (dx - x) * 0.7, yBase);
      const img = this.add.image(dx, y, "anonovo_numeros", Number(digit)).setOrigin(0.5, 1).setDepth(yBase);
      this.bob(img, 3, 1500, i * 260);
    });
    if (standing) this.addBlock(x, yBase, 84, 10);
  }

  /** Fogos saindo da caixa e abrindo sobre o mar, só enquanto eu estou na praia. */
  private startFireworks() {
    const colors = [0xffd36e, 0xff6fae, 0x6ee7ff, 0x9dff8a, 0xc58bff];
    const launch = () => {
      if (this.currentFloor !== 0) return;
      const tint = Phaser.Utils.Array.GetRandom(colors);
      const x = Phaser.Math.Between(210, 700);
      const y = Phaser.Math.Between(-50, 60); // sobre o mar; acima da borda do mapa é céu
      const rocket = this.add
        .image(16 * T, 4 * T, "flameDot")
        .setTint(tint)
        .setScale(0.5)
        .setBlendMode(Phaser.BlendModes.ADD)
        .setDepth(9500);
      this.uiCam?.ignore(rocket);
      this.tweens.add({
        targets: rocket,
        x,
        y,
        duration: 650,
        ease: "Quad.out",
        onComplete: () => {
          rocket.destroy();
          const flash = this.add
            .image(x, y, "softGlow")
            .setTint(tint)
            .setBlendMode(Phaser.BlendModes.ADD)
            .setAlpha(0.8)
            .setDepth(9499);
          const burst = this.add
            .particles(x, y, "flameDot", {
              speed: { min: 40, max: 170 },
              gravityY: 60,
              scale: { start: 0.75, end: 0.15 },
              alpha: { start: 1, end: 0, ease: "Quad.in" }, // brilha até quase o fim
              lifespan: { min: 800, max: 1500 },
              tint: [tint, tint, 0xffffff],
              blendMode: "ADD",
              emitting: false,
            })
            .setDepth(9500);
          this.uiCam?.ignore([flash, burst]);
          burst.explode(64);
          this.tweens.add({ targets: flash, alpha: 0, scale: 2, duration: 800, onComplete: () => flash.destroy() });
          this.time.delayedCall(1550, () => burst.destroy());
        },
      });
    };
    this.time.addEvent({ delay: 1300, loop: true, callback: launch });
  }

  /** Coloca um sprite DCSS (monstro/altar) num tile, com leve flutuacao opcional. */
  private addMon(key: string, c: number, r: number, scale: number, float = false) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    const s = this.add.image(x, y, key).setScale(scale).setDepth(y + 8);
    if (float) {
      this.tweens.add({
        targets: s,
        y: { from: y - 5, to: y + 5 },
        duration: 1500 + ((c * 7) % 5) * 160,
        yoyo: true,
        repeat: -1,
        ease: "Sine.inOut",
      });
    }
  }

  private addTombstone(c: number, r: number) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    const d = y;
    this.add.ellipse(x, y - 8, 28, 26, 0x565160).setDepth(d);
    this.add.rectangle(x, y, 28, 26, 0x565160).setStrokeStyle(2, 0x2c2836).setDepth(d);
    this.add.rectangle(x, y - 2, 16, 3, 0x2c2836).setDepth(d + 0.1);
    this.add.rectangle(x, y + 4, 11, 3, 0x2c2836).setDepth(d + 0.1);
    const hb = this.add.rectangle(x, y, 26, 22).setVisible(false);
    this.physics.add.existing(hb, true);
    this.obstacles.push(hb);
  }

  private addBonePile(c: number, r: number) {
    const x = c * T + T / 2;
    const y = r * T + T / 2;
    const d = y;
    const bone = 0xcfc8b4;
    const dk = 0x8a8470;
    for (const [dx, dy, ang] of [
      [-6, 2, 30],
      [5, -2, -20],
      [0, 5, 80],
      [-2, -4, 150],
    ] as Array<[number, number, number]>) {
      const rad = (ang * Math.PI) / 180;
      this.add.rectangle(x + dx, y + dy, 3, 18, bone).setStrokeStyle(1, dk).setAngle(ang).setDepth(d);
      this.add.ellipse(x + dx + Math.cos(rad) * 8, y + dy + Math.sin(rad) * 8, 5, 5, bone).setDepth(d);
      this.add.ellipse(x + dx - Math.cos(rad) * 8, y + dy - Math.sin(rad) * 8, 5, 5, bone).setDepth(d);
    }
  }

  private addPentagram(x: number, y: number, R: number) {
    this.add
      .ellipse(x, y, R * 3, R * 3, 0x8a1f3a, 0.12)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDepth(0.45);
    const g = this.add.graphics().setDepth(0.5);
    g.lineStyle(2, 0xb02a44, 0.9);
    g.strokeCircle(x, y, R);
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < 5; i++) {
      const a = -Math.PI / 2 + (i * 2 * Math.PI) / 5;
      pts.push([x + Math.cos(a) * R, y + Math.sin(a) * R]);
    }
    const order = [0, 2, 4, 1, 3, 0];
    g.beginPath();
    g.moveTo(pts[order[0]][0], pts[order[0]][1]);
    for (let i = 1; i < order.length; i++) g.lineTo(pts[order[i]][0], pts[order[i]][1]);
    g.strokePath();
  }

  // ---------- andares: camadas, camera e escadas ----------

  /** Executa fn e marca tudo que ela criar como pertencente ao andar f. */
  private buildFloorInto(f: number, fn: () => void) {
    const before = this.children.list.length;
    fn();
    for (const o of this.children.list.slice(before)) this.floorObjs[f].push(o);
  }

  /** Gera uma fissura jagged (lista de pontos) caminhando com jitter, presa à faixa do andar. */
  private crackPath(
    rnd: () => number,
    x0: number,
    y0: number,
    angle: number,
    steps: number,
    stepLen: number,
    yTop: number,
    yBot: number,
  ): Array<{ x: number; y: number }> {
    const pts = [{ x: x0, y: y0 }];
    let x = x0;
    let y = y0;
    let a = angle;
    for (let i = 0; i < steps; i++) {
      a += (rnd() - 0.5) * 0.9; // vira um pouco a cada passo (zig-zag do terremoto)
      x += Math.cos(a) * stepLen * (0.6 + rnd() * 0.8);
      y += Math.sin(a) * stepLen * (0.6 + rnd() * 0.8);
      x = Math.max(4, Math.min(W - 4, x));
      y = Math.max(yTop, Math.min(yBot, y));
      pts.push({ x, y });
    }
    return pts;
  }

  private strokePath(
    g: Phaser.GameObjects.Graphics,
    pts: Array<{ x: number; y: number }>,
    width: number,
    color: number,
    alpha: number,
    dy = 0,
  ) {
    g.lineStyle(width, color, alpha);
    g.beginPath();
    g.moveTo(pts[0].x, pts[0].y + dy);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y + dy);
    g.strokePath();
  }

  /**
   * Rachaduras de terremoto no chão de um andar (fissuras principais + galhos + entulho).
   * Chamado DENTRO do buildFloorInto -> fica na camada do andar (some com o andar vizinho) e
   * em depth baixo (acima do piso, abaixo de decoração/avatares).
   */
  private drawCracks(
    yTop: number,
    yBot: number,
    c: { crack: number; edge: number; glow?: number; rubble: number },
  ) {
    const g = this.add.graphics().setDepth(0.3);
    const rnd = mulberry32((yTop | 0) * 2654435761 + 101);
    const paths: Array<Array<{ x: number; y: number }>> = [];
    const mains = 4;
    for (let i = 0; i < mains; i++) {
      const fromLeft = rnd() < 0.5;
      const x0 = fromLeft ? rnd() * W * 0.3 : W - rnd() * W * 0.3;
      const y0 = yTop + rnd() * (yBot - yTop);
      const angle = (fromLeft ? 0 : Math.PI) + (rnd() - 0.5) * 1.4;
      const steps = 8 + Math.floor(rnd() * 7);
      const p = this.crackPath(rnd, x0, y0, angle, steps, 34, yTop, yBot);
      paths.push(p);
      if (rnd() < 0.75 && p.length > 4) {
        // galho saindo de um ponto do meio
        const bi = 2 + Math.floor(rnd() * (p.length - 3));
        const ba =
          Math.atan2(p[bi].y - p[bi - 1].y, p[bi].x - p[bi - 1].x) +
          (rnd() < 0.5 ? 1 : -1) * (0.6 + rnd() * 0.6);
        paths.push(this.crackPath(rnd, p[bi].x, p[bi].y, ba, 3 + Math.floor(rnd() * 4), 26, yTop, yBot));
      }
    }
    // brilho sob a fissura (só cripta) — energia vazando do terremoto
    if (c.glow !== undefined) for (const p of paths) this.strokePath(g, p, 7, c.glow, 0.16);
    // largura/sombra da fissura
    for (const p of paths) this.strokePath(g, p, 4, c.crack, 0.9);
    // núcleo escuro (a fenda de fato)
    for (const p of paths) this.strokePath(g, p, 1.6, 0x000000, 0.85);
    // realce de borda (deslocado 1.4px pra cima) dá volume/relevo
    for (const p of paths) this.strokePath(g, p, 1, c.edge, 0.5, -1.4);
    // entulho perto das fissuras
    for (const p of paths) {
      for (let k = 0; k < 3; k++) {
        const pt = p[1 + Math.floor(rnd() * (p.length - 1))];
        this.add
          .rectangle(pt.x + (rnd() - 0.5) * 16, pt.y + (rnd() - 0.5) * 12, 3 + rnd() * 3, 2 + rnd() * 2, c.rubble, 0.85)
          .setDepth(0.31)
          .setAngle(rnd() * 90);
      }
    }
  }

  /** Copia visual de uma divisoria pra ela aparecer tambem do andar vizinho. */
  private addDividerCopy(solid: boolean[][], row: number, floor: number, tint: number) {
    for (let c = 0; c < COLS; c++) {
      if (!solid[row][c]) continue;
      const key = (row * 7 + c) % 4 === 0 ? "wall2" : "wall";
      const img = this.add.image(c * T + T / 2, row * T + T / 2, key).setTint(tint).setDepth(1);
      if (this.paintedMap) img.setAlpha(0); // fundo pintado já mostra a divisória
      this.floorObjs[floor].push(img);
    }
  }

  /** Mostra so o andar f (esconde os outros) e ajusta a cor de fundo da camera. */
  private applyFloor(f: number) {
    for (let i = 0; i < this.floorObjs.length; i++) {
      const vis = i === f;
      for (const o of this.floorObjs[i]) {
        (o as unknown as { setVisible(v: boolean): void }).setVisible(vis);
      }
    }
    const cam = this.cameras.main;
    cam.removeBounds(); // sem travar nos limites: o player fica sempre centralizado
    if (f === 0) cam.setBackgroundColor(getFlags().theme === "anonovo" ? "#1c2d68" : "#2f7fae"); // cor do mar
    else if (f === 1) cam.setBackgroundColor("#07060d");
    else cam.setBackgroundColor(getFlags().novaEra ? "#0a1626" : "#050409"); // NE: cripta ascendida = azul-tech
  }

  /**
   * Regra UNICA de "esse player remoto me alcanca" (a mesma do audio de proximidade):
   * frescor da posicao + mesmo andar + (mesma sala de reuniao OU, fora de sala,
   * dentro de VOICE_MAX). Centraliza num so lugar pra audio/tela/stream-do-board/beep
   * nunca divergirem — divergencia aqui ja causou vazamento de voz no passado.
   */
  private canReach(
    sid: string,
    sp: { x: number; y: number },
    self: { x: number; y: number },
    myZone: number,
    requireFresh = true,
  ): boolean {
    // posicao stale (aba congelada / caiu) = nao confio — trava de frescor nas vias
    // de ENTRADA (tela/stream/beep). NAO no auto-mute (saida): travar o proprio mic
    // por frescor cortaria minha voz se a MINHA conexao engasgasse (todos ficam stale
    // de uma vez). O vazamento de saida ja e barrado no ganho do ouvinte.
    if (requireFresh && performance.now() - (this.lastPosAt.get(sid) ?? 0) > VOICE_STALE_MS) return false;
    if (floorOfY(sp.y) !== this.currentFloor) return false;
    const sz = zoneAt(sp.x, sp.y);
    return myZone >= 0 ? sz === myZone : sz < 0 && Math.hypot(sp.x - self.x, sp.y - self.y) < VOICE_MAX;
  }

  private useStair(tx: number, ty: number) {
    this.player.setPosition(tx, ty);
    (this.player.body as Phaser.Physics.Arcade.Body).reset(tx, ty);
    this.floorCdUntil = this.time.now + 600;
    const f = floorOfY(ty);
    this.currentFloor = f;
    this.applyFloor(f);
    this.cameras.main.centerOn(tx, ty);
    this.nameLabel.setPosition(tx, ty - 30);
    this.room?.send("move", {
      x: Math.round(tx),
      y: Math.round(ty),
      dir: this.lastDir,
      moving: false,
    });
  }

  private checkStairs() {
    if (!this.stairs.length) return;
    const px = this.player.x;
    const py = this.player.y;
    const now = this.time.now;
    let on = false;
    for (const s of this.stairs) {
      if (px >= s.x1 && px <= s.x2 && py >= s.y1 && py <= s.y2) {
        on = true;
        if (!this.stairLatch && now > this.floorCdUntil) {
          this.stairLatch = true;
          this.useStair(s.tx, s.ty);
        }
        break;
      }
    }
    if (!on) this.stairLatch = false;
  }

  /** Desenha uma escada e registra a zona que leva ao andar vizinho. */
  private addStaircase(col: number, row: number, up: boolean, label: string, tcol: number, trow: number) {
    const x = col * T + T / 2;
    const y = row * T + T / 2;
    this.add.image(x, y, up ? "stairs_up" : "stairs_down").setScale(1.5).setDepth(y);
    this.add
      .text(x, y + 26, label, {
        fontFamily: "monospace",
        fontSize: "10px",
        color: "#fff7d8",
        backgroundColor: "#000000aa",
        padding: { x: 4, y: 1 },
      })
      .setOrigin(0.5)
      .setDepth(9700); // placa sempre visivel (acima da escuridao da cripta)
    this.stairs.push({
      x1: (col - 1) * T,
      y1: row * T - 4,
      x2: (col + 2) * T,
      y2: (row + 1) * T + 4,
      tx: tcol * T + T / 2,
      ty: trow * T + T / 2,
    });
  }

  /**
   * Recalcula o volume por proximidade de cada faixa de voz. Roda no loop (1o
   * plano) E num timer enquanto a aba esta oculta. As posicoes continuam
   * chegando pelo WebSocket mesmo com a aba em 2o plano (so o requestAnimationFrame
   * congela), entao da pra atenuar quem se afasta (sem vazar) e manter quem esta
   * perto audivel — sem precisar mutar tudo.
   */
  /**
   * Reconexão do Colyseus com voz de pé: espera o nonce novo chegar (é assíncrono) e
   * reconecta a voz com a identidade nova. Poucas tentativas curtas — se não vier,
   * a próxima interação do usuário com o botão de voz resolve.
   */
  /**
   * Pós-connect: se o Colyseus reconectou DURANTE o connect da voz, a identidade do
   * LiveKit ficou presa no sessionId morto — reconecta com o atual (review V2).
   */
  private fixVoiceIdentity(): void {
    if (
      this.room &&
      this.voice.connected &&
      this.voice.getIdentity() !== this.room.sessionId
    ) {
      void this.reconnectVoiceWhenNonceArrives(this.room, loadSelection().name || "Convidado");
    }
  }

  private async reconnectVoiceWhenNonceArrives(room: Room, name: string): Promise<void> {
    for (let i = 0; i < 20 && this.room === room; i++) {
      if (this.voiceNonce) {
        try {
          await this.voice.reconnect(room.sessionId, name, this.voiceNonce);
        } catch {
          /* botão de voz re-tenta */
        }
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /**
   * F8 (V2): avalia (throttled) se a transcrição deve estar ATIVA — flag on + membro
   * logado + dentro de sala de reunião + voz com mic ligado + sem pausa manual — e
   * mantém o badge de estado. O áudio nunca sai do navegador; só texto vai ao servidor.
   */
  private evalScribe(myZone: number): void {
    const now = performance.now();
    if (now - this.lastScribeEval < 600) return;
    this.lastScribeEval = now;
    if (!getFlags().meetingScribe) {
      this.scribe?.setActive(false);
      this.updateScribeBadge("hidden");
      return;
    }
    if (!this.scribe) {
      this.scribe = new SpeechScribe();
      // fila de saída: o servidor tem anti-flood de 700ms — envios em rajada seriam
      // DESCARTADOS lá. Aqui a gente espaça (~800ms) e concatena o que acumular.
      this.scribe.onText = (t) => this.queueScribeText(t);
    }
    const inZone = myZone >= 0;
    const isMember = !!loadMember()?.memberId;
    const micOn = this.voice.connected && this.voice.micEnabled;
    // sessão ABERTA no servidor (≥2 membros na sala) — sem ela toda fala é descartada
    const recording = inZone && this.scribeRecZones.has(myZone);
    const eligible = inZone && isMember && micOn && !this.scribePaused && this.scribe.supported();
    // só captura quando existe sessão de verdade (não gasta reconhecimento à toa)
    this.scribe.setActive(eligible && recording);
    if (!inZone || !isMember) this.updateScribeBadge("hidden");
    else if (!this.scribe.supported()) this.updateScribeBadge("unsupported");
    else if (this.scribePaused) this.updateScribeBadge("paused");
    else if (!micOn) this.updateScribeBadge("nomic");
    else if (!recording) this.updateScribeBadge("waiting"); // sozinho / só com convidado
    else this.updateScribeBadge("on");
  }

  /** Enfileira texto transcrito e envia espaçado (≥800ms), concatenando o acumulado. */
  private queueScribeText(t: string): void {
    this.scribeOutbox = this.scribeOutbox ? `${this.scribeOutbox} ${t}` : t;
    if (this.scribeFlushT !== undefined) return;
    const wait = Math.max(0, 800 - (performance.now() - this.scribeSentAt));
    this.scribeFlushT = window.setTimeout(() => {
      this.scribeFlushT = undefined;
      const text = this.scribeOutbox.slice(0, 500);
      this.scribeOutbox = this.scribeOutbox.slice(500); // resto (raro) vai no próximo ciclo
      this.scribeSentAt = performance.now();
      try {
        this.room?.send("meeting:say", { text });
      } catch {
        /* sala reconectando — a fala se perde, aceitável */
      }
      if (this.scribeOutbox) this.queueScribeText(""); // agenda o excedente
    }, wait);
  }

  private updateScribeBadge(state: "hidden" | "on" | "waiting" | "paused" | "nomic" | "unsupported"): void {
    if (state === "hidden") {
      this.scribeBadge?.remove();
      this.scribeBadge = undefined;
      return;
    }
    if (!this.scribeBadge) {
      const b = document.createElement("div");
      b.style.cssText =
        "position:absolute;top:76px;left:50%;transform:translateX(-50%);z-index:9000;" +
        "font:12px monospace;color:#fff;background:#15131dd9;border:1px solid #3a3550;" +
        "border-radius:14px;padding:5px 12px;cursor:pointer;";
      b.onclick = () => {
        this.scribePaused = !this.scribePaused;
        this.lastScribeEval = 0; // re-avalia já
      };
      officeRoot().appendChild(b);
      this.scribeBadge = b;
    }
    const txt =
      state === "on"
        ? "🔴 transcrevendo a reunião — clique pra pausar a sua parte"
        : state === "waiting"
          ? "📋 ata automática: aguardando mais um membro logado entrar na sala"
          : state === "paused"
            ? "⏸️ sua transcrição está pausada — clique pra retomar"
            : state === "nomic"
              ? "📋 reunião com ata automática — ative a voz pra entrar na ata"
              : "📋 ata automática: use Chrome/Edge pra sua fala ser transcrita";
    if (this.scribeBadge.textContent !== txt) this.scribeBadge.textContent = txt;
  }

  /** F7 (V2): renderiza o emoji flutuando em cima do personagem do autor. */
  private showEmote(sid: string, e: string): void {
    if (!e) return;
    const sprite = sid === this.sessionId ? this.player : this.remotes.get(sid)?.sprite;
    if (!sprite || !sprite.visible) return; // autor em outro andar -> não mostra
    const t = this.add
      .text(sprite.x, sprite.y - 64, e, { fontSize: "26px" })
      .setOrigin(0.5)
      .setDepth(UI_DEPTH - 1)
      .setScale(0.5);
    this.uiCam?.ignore(t);
    this.tweens.add({
      targets: t,
      y: sprite.y - 112,
      scale: 1.15,
      alpha: { from: 1, to: 0 },
      duration: 2000,
      ease: "Cubic.easeOut",
      onComplete: () => t.destroy(),
    });
  }

  /** F2: aviso sonoro "alguém chegou/saiu do alcance da voz", com cooldown por pessoa. */
  /** Eu e quem está no meu alcance de conversa agora (tela dividida e janelinha). */
  private peopleNearMe(): Person[] {
    const speaking = this.voice.connected ? this.voice.speakingIds() : null;
    const mine = this.presence?.mine ?? {};
    const people: Person[] = [
      {
        id: this.sessionId,
        name: `${this.myName} (você)`,
        charId: this.charIndex,
        speaking: !!speaking?.has(this.sessionId),
        micOn: this.voice.micEnabled,
        hand: this.handRaised,
        status: statusIcon(mine),
        note: statusLine(mine),
      },
    ];
    const state = this.room?.state as unknown as { players?: { get(id: string): any } } | undefined;
    const self = { x: this.player.x, y: this.player.y };
    const myZone = zoneAt(self.x, self.y);
    this.remotes.forEach((_r, sid) => {
      const sp = state?.players?.get(sid);
      if (!sp || !this.canReach(sid, sp, self, myZone)) return;
      people.push({
        id: sid,
        name: String(sp.name),
        charId: Number(sp.charId) || 0,
        speaking: !!speaking?.has(sid),
        micOn: this.voice.isMicOn(sid),
        hand: !!sp.handRaised,
        status: statusIcon(sp),
        note: statusLine(sp),
      });
    });
    return people;
  }

  /** Auto-mute por privacidade: só transmite se alguém pode me ouvir. */
  private syncMic() {
    const state = this.room?.state as unknown as { players?: { get(id: string): any } } | undefined;
    if (!this.voice.connected || !state?.players) return;
    const self = { x: this.player.x, y: this.player.y };
    const myZone = zoneAt(self.x, self.y);
    let audible = false;
    this.remotes.forEach((_r, sid) => {
      if (audible) return;
      const sp = state.players?.get(sid);
      // saida (meu mic): SEM trava de frescor — ver canReach. Um engasgo na minha
      // conexao nao pode me silenciar pra quem esta do meu lado.
      if (sp && this.canReach(sid, sp, self, myZone, false)) audible = true;
    });
    // enquanto eu apresento o board (stream), mantenho o mic ligado mesmo que o
    // auto-mute nao detecte alguem "alcancavel" — quem esta longe ainda e barrado
    // no ganho do ouvinte. Sem isso, clicar em "stream" no gestor me mutava.
    const streamingBoard = this.kanban?.isStreaming() ?? false;
    const wantMic = this.voiceOn && (audible || streamingBoard);
    if (wantMic !== this.voice.micEnabled) void this.voice.setMicEnabled(wantMic);
    if (this.voice.micEnabled !== this.lastMic) {
      this.lastMic = this.voice.micEnabled;
      this.updateVoiceBtn();
    }
  }

  private proxChime(sid: string, entered: boolean): void {
    if (!sid || sid === this.sessionId) return;
    if (!getFlags().proxSound || this.presence?.busy) return;
    const now = performance.now();
    // anti-flap POR DIREÇÃO: só suprime repetição do MESMO evento (enter→enter). A
    // transição oposta (entrou e saiu em <2s) sempre toca — senão o aviso mente.
    const prev = this.proxChimeAt.get(sid);
    if (prev && prev.entered === entered && now - prev.at < 2000) return;
    this.proxChimeAt.set(sid, { at: now, entered });
    playProxChime(entered);
  }

  private recomputeVoiceProximity() {
    if (!this.voice.connected) return;
    const state = this.room?.state as unknown as { players?: { get(id: string): any } } | undefined;
    if (!this.room || !state?.players) {
      // sem estado confiavel (reconectando / antes do 1o sync): silencio total em vez
      // de deixar os ultimos volumes tocando — fail-safe de privacidade.
      this.voice.applyGains(() => 0);
      this.voice.applyShareVisibility(() => false); // share (video+audio) muta junto
      return;
    }
    const self = { x: this.player.x, y: this.player.y };
    const myZone = zoneAt(self.x, self.y);
    const now = performance.now();
    // F8 (review final): o gate do ESCRIBA também roda aqui (caminho event-driven de
    // 2º plano) — com a aba oculta o update() congela e a elegibilidade não pode
    // congelar junto (ex.: voz caiu -> reconhecimento tem que parar).
    this.evalScribe(myZone);
    // FIX (review V2): o share (video + AUDIO) e gated AQUI — recomputeVoiceProximity roda
    // nos caminhos event-driven (timer de 2o plano + updates do WS), nao so no rAF. Antes,
    // o mute do share-audio dependia do update() e congelava com a aba oculta (o exato
    // invariante historico do vazamento).
    this.voice.applyShareVisibility((id) => {
      const p = state.players?.get(id);
      return !!p && this.canReach(id, p, self, myZone);
    });
    this.voice.applyGains((id) => {
      const p = state.players?.get(id);
      if (!p) return 0;
      // FAIL-SAFE de privacidade: se a posicao parou de atualizar (a pessoa
      // congelou a aba / caiu / lag), NAO confio nela -> silencio. Sem isso, uma
      // posicao stale (perto/na-sala) ficava com volume alto mesmo com a pessoa
      // longe = vazamento esporadico de voz.
      if (now - (this.lastPosAt.get(id) ?? 0) > VOICE_STALE_MS) return 0;
      if (floorOfY(p.y) !== this.currentFloor) return 0;
      const tz = zoneAt(p.x, p.y);
      if (myZone >= 0 || tz >= 0) return myZone >= 0 && myZone === tz ? 1 : 0;
      const d = Math.hypot(p.x - self.x, p.y - self.y);
      const t = Math.max(0, Math.min(1, (VOICE_MAX - d) / (VOICE_MAX - VOICE_FULL)));
      return t * t;
    });
  }

  update() {
    const body = this.player.body as Phaser.Physics.Arcade.Body;
    body.setVelocity(0);

    // com o gestor de tarefas OU a central de senhas aberta, o teclado e do overlay DOM
    // (nao move o boneco; libera digitar nos inputs)
    const uiOpen = this.anyOverlayOpen();
    const jx = uiOpen ? 0 : this.joyVec.x;
    const jy = uiOpen ? 0 : this.joyVec.y;
    const J = 0.28; // zona morta do joystick
    const left = !uiOpen && (this.cursors.left.isDown || this.keys.A.isDown || jx < -J);
    const right = !uiOpen && (this.cursors.right.isDown || this.keys.D.isDown || jx > J);
    const up = !uiOpen && (this.cursors.up.isDown || this.keys.W.isDown || jy < -J);
    const down = !uiOpen && (this.cursors.down.isDown || this.keys.S.isDown || jy > J);

    // com o board aberto, libera o teclado pros inputs do DOM (Phaser captura
    // SPACE/WASD/setas com preventDefault, o que impediria de digitar).
    const kbd = this.input.keyboard;
    if (kbd && kbd.enabled === uiOpen) {
      kbd.enabled = !uiOpen;
      if (uiOpen) kbd.disableGlobalCapture();
      else kbd.enableGlobalCapture();
    }

    if (left) body.setVelocityX(-SPEED);
    else if (right) body.setVelocityX(SPEED);
    if (up) body.setVelocityY(-SPEED);
    else if (down) body.setVelocityY(SPEED);
    body.velocity.normalize().scale(SPEED);

    const moving = left || right || up || down;
    if (moving) this.presence?.moved();
    let dir = this.lastDir;
    if (left) dir = 2;
    else if (right) dir = 3;
    else if (up) dir = 1;
    else if (down) dir = 0;
    this.lastDir = dir;

    const i = this.charIndex;
    if (moving) this.player.anims.play(`c${i}_${DIR_NAME[dir]}`, true);
    else {
      this.player.anims.stop();
      this.player.setFrame(IDLE_FRAME[dir]);
    }
    this.player.setDepth(this.player.y);
    this.nameLabel.setPosition(this.player.x, this.player.y - 30);
    // F5 — nuvem privada do atraso segue o avatar (visível só pra mim, só com o flag on)
    if (this.localCloud) {
      this.localCloud.setPosition(this.player.x + 22, this.player.y - 52).setDepth(this.player.y + 1);
      this.localCloud.setVisible(getFlags().climate && this.myOverdue > 0);
    }

    // troca de andar (deduzida pelo Y) + gatilho das escadas
    const fNow = floorOfY(this.player.y);
    if (fNow !== this.currentFloor) {
      this.currentFloor = fNow;
      this.applyFloor(fNow);
    }
    this.checkStairs();

    // anel de "falando"
    const speaking = this.voice.connected ? this.voice.speakingIds() : null;
    if (this.localRing) {
      this.localRing
        .setPosition(this.player.x, this.player.y + 16)
        .setDepth(this.player.y - 1)
        .setVisible(!!speaking && speaking.has(this.sessionId));
    }

    // levantar a mao (tecla H) + ✋ acima do proprio personagem
    if (this.handKey && Phaser.Input.Keyboard.JustDown(this.handKey)) this.toggleHand();
    this.localHand?.setPosition(this.player.x, this.player.y - 48).setVisible(this.handRaised);

    // bola de fogo (espaco)
    if (this.fireKey && Phaser.Input.Keyboard.JustDown(this.fireKey)) this.castFireball();

    // minha barra de HP (so aparece quando levo dano)
    if (this.myHpBg && this.myHpFill) {
      this.updateHpBar(
        this.myHpBg,
        this.myHpFill,
        this.player.x,
        this.player.y - 44,
        this.myHp,
        this.myMaxHp,
        this.myDmgAt,
        this.time.now,
        true,
      );
    }

    // envia minha posicao (throttle ~80ms)
    const now = this.time.now;
    if (this.room && now - this.lastSent > 80) {
      this.lastSent = now;
      this.room.send("move", {
        x: Math.round(this.player.x),
        y: Math.round(this.player.y),
        dir,
        moving,
      });
    }

    // atualiza remotos (interpolacao)
    if (this.room) {
      // ATENCAO: logo apos entrar/reconectar, `this.room` ja existe mas
      // `state.players` ainda pode ser undefined por alguns frames ate o 1o sync
      // chegar (a janela e ~0 em localhost, mas varios frames com latencia de
      // rede). Por isso TODO acesso a `state.players` usa `?.` — sem isso, um
      // `state.players.get(...)` lancava a cada frame e CONGELAVA o jogo (parecia
      // "nao da pra andar" pra quem estava online de verdade).
      const state = this.room.state as unknown as { players?: { get(id: string): any } };
      // meu HP (detecta dano pra mostrar a barra)
      const meState = state.players?.get(this.sessionId);
      if (meState && typeof meState.hp === "number") {
        if (meState.hp < this.myHp) {
          this.myDmgAt = this.time.now;
          // som LOCAL de dano (só eu ouço); a morte tem o próprio som no "died"
          if (meState.hp > 0) playHitSound();
        }
        this.myHp = meState.hp;
        if (typeof meState.maxHp === "number" && meState.maxHp > 0) this.myMaxHp = meState.maxHp;
        // F8: cosmético do meu avatar (título no nome + tint de prestígio) — só muda no level-change
        if (getFlags().cosmetics && typeof meState.level === "number" && meState.level !== this.myCosLevel) {
          this.myCosLevel = meState.level;
          const tint = cosmeticTint(meState.level);
          if (tint !== null) this.player.setTint(tint);
          else this.player.clearTint();
        }
      }
      this.setTag(this.nameLabel, this.myName, meState?.level, this.presence?.mine ?? {});
      this.remotes.forEach((r, sid) => {
        const p = state.players?.get(sid);
        if (!p) return;
        const vis = floorOfY(p.y) === this.currentFloor; // so vejo quem esta no meu andar
        r.sprite.x += (p.x - r.sprite.x) * 0.25;
        r.sprite.y += (p.y - r.sprite.y) * 0.25;
        r.sprite.setDepth(r.sprite.y).setVisible(vis);
        // corpo de colisão segue os pés do remoto (teleporta; imóvel)
        (r.body.body as Phaser.Physics.Arcade.Body | null)?.reset(r.sprite.x, r.sprite.y + 18);
        const dn = DIR_NAME[p.dir] ?? "down";
        if (p.moving) r.sprite.anims.play(`c${p.charId}_${dn}`, true);
        else {
          r.sprite.anims.stop();
          r.sprite.setFrame(IDLE_FRAME[p.dir] ?? FRAME.downIdle);
        }
        r.label.setPosition(r.sprite.x, r.sprite.y - 30).setVisible(vis);
        this.setTag(r.label, r.name, p.level, p);
        r.ring
          .setPosition(r.sprite.x, r.sprite.y + 16)
          .setDepth(r.sprite.y - 1)
          .setVisible(vis && !!speaking && speaking.has(sid));
        r.hand.setPosition(r.sprite.x, r.sprite.y - 60).setVisible(vis && !!p.handRaised);
        // HP do remoto (detecta dano + desenha a barra)
        if (typeof p.hp === "number") {
          if (p.hp < r.hp) r.dmgAt = this.time.now;
          r.hp = p.hp;
        }
        // F8: cosmético do remoto (título no nome + tint) — glória pública, só muda no level-change
        if (getFlags().cosmetics && typeof p.level === "number" && p.level !== r.cosLevel) {
          r.cosLevel = p.level;
          const tint = cosmeticTint(p.level);
          if (tint !== null) r.sprite.setTint(tint);
          else r.sprite.clearTint();
        }
        const rMax = typeof p.maxHp === "number" && p.maxHp > 0 ? p.maxHp : 100;
        this.updateHpBar(r.hpBg, r.hpFill, r.sprite.x, r.sprite.y - 44, r.hp, rMax, r.dmgAt, this.time.now, vis);
      });

      // mão, status ou reunião de alguém mudou: atualiza a lista (sem refazer a cada frame)
      const meetings = this.meetingZones();
      let handsSig = `${this.handRaised}${this.rosterIcon(this.sessionId, this.player, meetings)}`;
      this.remotes.forEach((_r, sid) => {
        const p = state.players?.get(sid);
        if (p) handsSig += `,${sid}${p.handRaised ? "✋" : ""}${this.rosterIcon(sid, p, meetings)}`;
      });
      if (handsSig !== this.lastHandsSig) {
        this.lastHandsSig = handsSig;
        this.refreshRoster();
      }

      // zona de reuniao + voz (proximidade ou bolha da sala)
      const self = { x: this.player.x, y: this.player.y };
      const myZone = zoneAt(self.x, self.y);
      this.updateMeetingBadge(myZone >= 0);
      this.evalScribe(myZone); // F8: escriba liga/desliga conforme a elegibilidade (throttled)

      // beep baixo quando alguem PERTO (mesma distancia do audio) levanta a mao
      this.remotes.forEach((_r, sid) => {
        const sp = state.players?.get(sid);
        if (!sp) return;
        const raised = !!sp.handRaised;
        const was = this.prevHand.get(sid);
        this.prevHand.set(sid, raised);
        if (was === undefined || !raised || was) return; // 1a vez vista, ou nao e subida
        if (this.canReach(sid, sp, self, myZone)) this.playHandBeep();
      });

      // "stream" do gestor: se alguem perto esta streamando, auto-abre o board;
      // ao se afastar, fecha (a menos que eu tenha aberto na mao).
      let nearBoardStream = false;
      this.remotes.forEach((_r, sid) => {
        if (nearBoardStream) return;
        const sp = state.players?.get(sid);
        if (!sp || !sp.streamingBoard) return;
        if (this.canReach(sid, sp, self, myZone)) nearBoardStream = true;
      });
      if (this.kanban) {
        if (nearBoardStream) {
          if (!this.kanban.isOpen()) this.kanban.open(true); // open() respeita o "dispensar"
        } else {
          this.kanban.clearStreamDismiss(); // saiu de perto: pode reabrir no futuro
          if (this.kanban.isStreamOpened()) this.kanban.close(false);
        }
      }

      if (shareStage.isOpen()) {
        shareStage.setPeople(this.peopleNearMe());
      }

      if (this.voice.connected) {
        // (a visibilidade do share — video E audio — e aplicada DENTRO do recompute,
        // que roda tambem nos caminhos de 2o plano; ver review V2)
        this.recomputeVoiceProximity();

        this.syncMic();
      }
    } else if (this.voice.connected) {
      // Sem estado do jogo (reconectando ao Colyseus): NAO congelar os volumes.
      // Silencia todo mundo ate o jogo voltar — senao a voz de quem estava perto
      // "vaza" pelo ambiente inteiro durante o blip de reconexao (bug intermitente).
      this.voice.applyGains(() => 0);
      this.voice.applyShareVisibility(() => false); // share (video+audio) some/muta junto
    }

    if (this.fireBtn) this.fireBtn.setPosition(this.scale.width - 22, this.scale.height - 112);
    if (this.isTouch) this.handlePinch();
    if (this.voice.sharing !== this.lastSharing) {
      this.lastSharing = this.voice.sharing;
      this.updateShareBtn();
    }
    if (this.room && this.reconnectBadge) this.showReconnecting(false);

    // escuridao da cripta: quase tudo preto, revelando so ao redor das luzes
    if (this.currentFloor === 2 && this.darkRT) {
      const rt = this.darkRT;
      rt.clear();
      // NE: a cripta ascendeu — escuridão clareada (azul-tech, menos opaca) em vez de quase-preto
      if (getFlags().novaEra) rt.fill(0x0a1626, 0.78);
      else rt.fill(0x020109, 0.96);
      rt.erase("lightBig", this.player.x - 150, this.player.y - 150);
      for (const L of this.cryptLights) rt.erase("lightSmall", L.x - 95, L.y - 95);
      this.remotes.forEach((r, sid) => {
        const p = (this.room?.state as unknown as { players?: { get(id: string): any } } | undefined)
          ?.players?.get(sid);
        if (p && floorOfY(p.y) === 2) rt.erase("lightSmall", r.sprite.x - 95, r.sprite.y - 95);
      });
    }
  }
}
