/**
 * Avisos pra quando o escritório não está à vista: notificação do computador (se a pessoa ligou)
 * e o recado no título da aba. Com o escritório na frente não faz nada: a tela já mostra.
 */
const LS = "ev_notify";
const TITLE = document.title;

class Notifier {
  // no Android a página não pode criar notificação sozinha (só via service worker)
  readonly supported = typeof Notification !== "undefined" && !/Android/i.test(navigator.userAgent);

  constructor() {
    const back = () => {
      if (!document.hidden) document.title = TITLE;
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
  }

  /** O navegador já respondeu? "default" = ainda dá pra perguntar. */
  get permission(): NotificationPermission {
    return this.supported ? Notification.permission : "denied";
  }

  get on(): boolean {
    return this.permission === "granted" && localStorage.getItem(LS) !== "0";
  }

  /** Só funciona dentro de um clique (exigência do navegador). */
  async turnOn(): Promise<boolean> {
    if (!this.supported) return false;
    localStorage.setItem(LS, "1");
    if (this.permission === "default") await Notification.requestPermission();
    return this.on;
  }

  turnOff(): void {
    localStorage.setItem(LS, "0");
  }

  /** `quiet`: só o título da aba (quem está ocupado). Avisos com a mesma `tag` se substituem. */
  push(text: string, tag: string, quiet = false): void {
    if (!document.hidden && document.hasFocus()) return;
    document.title = text;
    if (quiet || !this.on) return;
    try {
      const n = new Notification("Escritório", { body: text, tag });
      n.onclick = () => {
        window.focus();
        n.close();
      };
    } catch {
      /* o navegador recusou: fica o título */
    }
  }
}

export const notifier = new Notifier();
