import { Room, RoomEvent, Track } from "livekit-client";
import type {
  LocalTrackPublication,
  RemoteAudioTrack,
  RemoteParticipant,
  RemoteTrack,
  RemoteVideoTrack,
} from "livekit-client";
import { SERVER_HTTP_URL } from "./room";
import { getFlags } from "./config";
import { onDrag, shareStage } from "../ui/stage";
import { DrawLayer } from "../ui/draw";
import { officeRoot } from "../ui/dock";

export type Vec = { x: number; y: number };
export type MicDevice = { deviceId: string; label: string };

type ShareEntry = { track: RemoteVideoTrack; visible: boolean };

const LS_MIC = "ev_micDeviceId";

/**
 * Voz por proximidade + compartilhamento de tela (LiveKit, sala unica).
 * - Audio: volume por distancia/zona; auto-mute fica a cargo da cena.
 * - Tela: palco dividido com o escritorio (ui/stage.ts) + previa da propria tela.
 * - Microfone: device selecionavel (lembrado em localStorage).
 */
export class VoiceManager {
  private room?: Room;
  private tracks = new Map<string, RemoteAudioTrack>();
  private els = new Map<string, HTMLMediaElement>();
  private shares = new Map<string, ShareEntry>();
  // F3: áudio do compartilhamento de tela — FORA do fade de proximidade (toca cheio
  // pra quem está vendo o share; a entrega da track já é gated pelo motor da F1).
  private shareAudioEls = new Map<string, HTMLMediaElement>();
  private selfShare?: { card: HTMLDivElement; layer: DrawLayer };
  private micDeviceId: string | undefined = (() => {
    try {
      return localStorage.getItem(LS_MIC) || undefined;
    } catch {
      return undefined;
    }
  })();
  connected = false;
  micEnabled = false;
  sharing = false;
  private connectedIdentity?: string; // identidade no LiveKit (= sessionId atual do Colyseus)
  /**
   * F1: chamado quando a voz fica pronta (connect E reconexões do LiveKit). A cena
   * usa pra mandar "voice:ready" pro servidor ressincronizar as assinaturas de áudio.
   */
  onReady?: () => void;

  async connect(identity: string, displayName: string, nonce: string): Promise<void> {
    if (this.connected) return;
    if (!nonce) throw new Error("nonce da voz ainda não chegou — tente de novo");
    // O /token NÃO aceita identidade escolhida pelo cliente: o nonce (emitido pelo
    // servidor, atado à sessão Colyseus) é quem determina a identidade no LiveKit.
    // Vai por HEADER, não por query — URL cai em access log de proxy (regra da casa:
    // nada de credencial em log).
    const resp = await fetch(`${SERVER_HTTP_URL}/token?name=${encodeURIComponent(displayName)}`, {
      headers: { "X-Voice-Nonce": nonce },
    });
    if (!resp.ok) throw new Error(`token HTTP ${resp.status}`);
    const data = (await resp.json()) as { token?: string; url?: string; error?: string };
    if (!data.token || !data.url) throw new Error(data.error ?? "token/url ausente");

    const room = new Room({ adaptiveStream: true, dynacast: true });

    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, p: RemoteParticipant) => {
      if (track.source === Track.Source.ScreenShareAudio) {
        // F3: áudio do share. NASCE MUDO (deny-by-default, espelho do setVolume(0) do mic):
        // só desmuta quando applyShareVisibility confirmar que este ouvinte pode ver o
        // share — cobre a janela do autoSubscribe até o servidor desassinar E o caso da
        // aba em 2º plano (review V2). O attach vem antes do muted (attach sobrescreve).
        const el = track.attach();
        (el as HTMLAudioElement).muted = true;
        el.style.display = "none";
        document.body.appendChild(el);
        this.shareAudioEls.set(p.identity, el);
        this.markShareAudio(p.identity, true);
      } else if (track.kind === Track.Kind.Audio) {
        const at = track as RemoteAudioTrack;
        this.tracks.set(p.identity, at);
        const el = at.attach();
        el.style.display = "none";
        document.body.appendChild(el);
        this.els.set(p.identity, el);
        at.setVolume(0);
      } else if (track.kind === Track.Kind.Video && track.source === Track.Source.ScreenShare) {
        this.addShare(p.identity, p.name || "Alguém", track as RemoteVideoTrack);
      }
    });

    room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack, _pub, p: RemoteParticipant) => {
      if (track.source === Track.Source.ScreenShareAudio) {
        this.dropShareAudio(p.identity);
        this.markShareAudio(p.identity, false);
      } else if (track.kind === Track.Kind.Audio) {
        this.els.get(p.identity)?.remove();
        this.els.delete(p.identity);
        this.tracks.delete(p.identity);
      } else if (track.source === Track.Source.ScreenShare) {
        this.removeShare(p.identity);
      }
    });

    room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
      this.els.get(p.identity)?.remove();
      this.els.delete(p.identity);
      this.tracks.delete(p.identity);
      this.dropShareAudio(p.identity);
      this.removeShare(p.identity);
    });

    room.on(RoomEvent.LocalTrackUnpublished, (pub: LocalTrackPublication) => {
      if (pub.source === Track.Source.ScreenShare) {
        this.sharing = false;
        this.hideSelfShare();
      }
    });

    // reconexão do LiveKit (rede piscou): o servidor precisa re-aplicar as assinaturas
    room.on(RoomEvent.Reconnected, () => this.onReady?.());
    // queda de verdade: derruba as flags NA HORA (a cena lê connected/micEnabled pra
    // decidir coisas como o escriba — não podem ficar stale-true; review final)
    room.on(RoomEvent.Disconnected, () => {
      this.connected = false;
      this.micEnabled = false;
      this.sharing = false;
    });

    await room.connect(data.url, data.token);
    this.room = room;
    this.connected = true;
    this.connectedIdentity = identity;
    this.onReady?.();
  }

  getIdentity(): string | undefined {
    return this.connectedIdentity;
  }

  /** Reconecta a voz com uma nova identidade (apos o Colyseus trocar o sessionId). */
  async reconnect(identity: string, displayName: string, nonce: string): Promise<void> {
    this.disconnect();
    await this.connect(identity, displayName, nonce);
  }

  async setMicEnabled(on: boolean): Promise<void> {
    this.micEnabled = on;
    if (this.room) {
      await this.room.localParticipant.setMicrophoneEnabled(
        on,
        on && this.micDeviceId ? { deviceId: this.micDeviceId } : undefined,
      );
      this.onReady?.(); // publicou/despublicou track -> servidor ressincroniza os SIDs JA
    }
  }

  /** Lista os microfones disponiveis (rotulos so aparecem apos permissao). */
  async listMics(): Promise<MicDevice[]> {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices
        .filter((d) => d.kind === "audioinput")
        .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Microfone ${i + 1}` }));
    } catch {
      return [];
    }
  }

  /** Minha tela, enquanto eu apresento. */
  selfShareTrack(): MediaStreamTrack | undefined {
    if (!this.sharing) return undefined;
    return this.room?.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.videoTrack?.mediaStreamTrack;
  }

  getMicDeviceId(): string | undefined {
    return this.micDeviceId;
  }

  async setMicDevice(deviceId: string): Promise<void> {
    this.micDeviceId = deviceId;
    try {
      localStorage.setItem(LS_MIC, deviceId);
    } catch {
      /* ignore */
    }
    if (this.room) {
      try {
        await this.room.switchActiveDevice("audioinput", deviceId);
      } catch {
        /* ignore */
      }
    }
  }

  async startScreenShare(): Promise<boolean> {
    if (!this.room) return false;
    try {
      // Qualidade desde o 1o segundo (menos "pixelado por 10s"):
      // - contentHint "detail" → encoder prioriza nitidez (texto) em vez de fluidez;
      // - sem simulcast → publica direto na camada cheia (sem comecar na baixa);
      // - bitrate alto + maintain-resolution → preserva a resolucao sob banda apertada,
      //   derrubando FPS (tela e quase estatica) em vez de borrar a imagem.
      await this.room.localParticipant.setScreenShareEnabled(
        true,
        // F3: com o flag ligado, pede também o ÁUDIO (aba do Chrome / sistema no Windows).
        // Se o usuário não marcar "compartilhar áudio", só o vídeo é publicado — sem erro.
        { audio: getFlags().shareAudio, systemAudio: "include", contentHint: "detail" },
        {
          simulcast: false,
          degradationPreference: "maintain-resolution",
          screenShareEncoding: { maxBitrate: 4_000_000, maxFramerate: 15 },
        },
      );
      this.sharing = this.room.localParticipant.isScreenShareEnabled;
      if (this.sharing) this.showSelfShare();
      this.onReady?.(); // publicou tracks novas (video/audio) -> servidor ressincroniza JA
      return this.sharing;
    } catch {
      this.sharing = false;
      return false;
    }
  }

  async stopScreenShare(): Promise<void> {
    if (this.room) await this.room.localParticipant.setScreenShareEnabled(false);
    this.sharing = false;
    this.hideSelfShare();
    this.onReady?.(); // despublicou -> servidor limpa os SIDs antigos JA
  }

  applyGains(gainFor: (identity: string) => number): void {
    if (!this.connected) return;
    this.tracks.forEach((track, id) => {
      track.setVolume(Math.max(0, Math.min(1, gainFor(id))));
    });
  }

  /**
   * Solta a faixa de um participante imediatamente (silencia + desanexa), sem
   * esperar o timeout do LiveKit. Usado quando o Colyseus ja removeu o jogador —
   * evita faixa-zumbi tocando depois que a pessoa saiu.
   */
  dropTrack(id: string): void {
    this.tracks.get(id)?.setVolume(0);
    this.els.get(id)?.remove();
    this.els.delete(id);
    this.tracks.delete(id);
    this.dropShareAudio(id);
  }

  /**
   * Solta o áudio de share de um participante SILENCIANDO ANTES de remover: um <audio>
   * com srcObject continua tocando fora do DOM (a track segura a referência) — remover
   * sem mutar/pausar deixava som fantasma (review V2).
   */
  private dropShareAudio(id: string): void {
    const el = this.shareAudioEls.get(id) as HTMLAudioElement | undefined;
    if (el) {
      el.muted = true;
      try {
        el.pause();
        el.srcObject = null;
      } catch {
        /* ignore */
      }
      el.remove();
    }
    this.shareAudioEls.delete(id);
  }

  applyShareVisibility(shouldShow: (identity: string) => boolean): void {
    this.shares.forEach((s, id) => {
      const show = shouldShow(id);
      if (show !== s.visible) {
        s.visible = show;
        shareStage.setVisible(id, show);
      }
    });
    // F3: "quem VÊ o share, ouve o share" — áudio do share muta junto com o card.
    this.shareAudioEls.forEach((el, id) => {
      const s = this.shares.get(id);
      (el as HTMLAudioElement).muted = !(s?.visible ?? false);
    });
  }

  /** O microfone deste participante está no ar? */
  isMicOn(id: string): boolean {
    return this.room?.remoteParticipants.get(id)?.isMicrophoneEnabled ?? false;
  }

  speakingIds(): Set<string> {
    const ids = new Set<string>();
    if (this.room) {
      for (const p of this.room.remoteParticipants.values()) if (p.isSpeaking) ids.add(p.identity);
      if (this.room.localParticipant.isSpeaking) ids.add(this.room.localParticipant.identity);
    }
    return ids;
  }

  disconnect(): void {
    try {
      this.room?.disconnect();
    } catch {
      /* ignore */
    }
    this.els.forEach((el) => el.remove());
    this.els.clear();
    this.tracks.clear();
    for (const id of [...this.shareAudioEls.keys()]) this.dropShareAudio(id);
    for (const id of [...this.shares.keys()]) this.removeShare(id);
    this.hideSelfShare();
    this.connected = false;
    this.micEnabled = false;
    this.sharing = false;
  }

  // ---- telas dos outros (palco dividido) ----

  private addShare(id: string, name: string, track: RemoteVideoTrack): void {
    this.removeShare(id);
    const video = track.attach() as HTMLVideoElement;
    video.muted = true;
    shareStage.add(id, name, video, this.shareAudioEls.has(id));
    this.shares.set(id, { track, visible: false });
  }

  /** F3: indicador 🔊 na tela compartilhada (o áudio pode chegar antes ou depois do vídeo). */
  private markShareAudio(id: string, hasAudio: boolean): void {
    shareStage.setAudio(id, hasAudio);
  }

  private removeShare(id: string): void {
    const s = this.shares.get(id);
    if (!s) return;
    try {
      s.track.detach();
    } catch {
      /* ignore */
    }
    shareStage.remove(id);
    this.shares.delete(id);
  }

  // ---- self-view: quem compartilha ve a propria tela ----

  // PiP pequeno no canto: quem compartilha so precisa confirmar que esta no ar,
  // sem cobrir o escritorio (nao abre aba nem rouba o foco do trabalho).
  private showSelfShare(): void {
    const pub = this.room?.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    const track = pub?.videoTrack;
    if (!track) return;
    this.hideSelfShare();
    const card = document.createElement("div");
    card.style.cssText =
      "position:absolute;right:12px;bottom:112px;z-index:8999;background:#15131d;" +
      "border:2px solid #2a7a3a;border-radius:9px;padding:5px;box-shadow:0 4px 16px #000b;";
    const header = document.createElement("div");
    header.style.cssText =
      "font:10px monospace;color:#9fe6b0;margin-bottom:3px;display:flex;align-items:center;gap:4px;";
    const label = document.createElement("span");
    label.textContent = "⤡ compartilhando";
    label.style.flex = "1";
    header.title = "Arraste pra mudar o tamanho";
    header.style.cursor = "nwse-resize";
    header.style.touchAction = "none";
    const video = track.attach() as HTMLVideoElement;
    video.muted = true;
    video.style.cssText =
      "display:block;width:180px;max-width:80cqw;border-radius:4px;background:#000;";
    // laser e caneta também pra quem apresenta, e é aqui que aparece o que os outros apontam
    const layer = new DrawLayer(this.room!.localParticipant.identity, video);
    for (const b of layer.buttons) {
      b.style.cssText = "border:none;border-radius:5px;background:#2b2740;padding:2px 5px;font-size:11px;cursor:pointer;";
    }
    header.append(label, ...layer.buttons);
    card.append(header, layer.el);
    // ancorada embaixo à direita: puxar pra esquerda aumenta
    onDrag(header, "nwse-resize", (x) => {
      const w = card.getBoundingClientRect().right - x;
      video.style.width = `${Math.max(120, Math.min(720, w))}px`;
    });
    officeRoot().appendChild(card);
    this.selfShare = { card, layer };
  }

  private hideSelfShare(): void {
    if (!this.selfShare) return;
    this.selfShare.layer.destroy();
    this.selfShare.card.remove();
    this.selfShare = undefined;
  }
}
