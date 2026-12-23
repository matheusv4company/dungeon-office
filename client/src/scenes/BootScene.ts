import Phaser from "phaser";
import { CHARACTERS, charKey } from "../characters";
import { loadConfig, getFlags, THEME_PROPS, type Theme } from "../net/config";
import { registerGam } from "../dev/gam";

const WEAPONS = [
  "long_sword1",
  "battle_axe1",
  "war_axe1",
  "mace1",
  "morningstar1",
  "scimitar1",
  "broad_axe1",
  "flail1",
];
const SHIELDS = ["buckler1", "kite_shield1", "tower_shield1"];

/** Pre-carrega assets (dungeon + 10 personagens) e entra na selecao. */
export class BootScene extends Phaser.Scene {
  constructor() {
    super("boot");
  }

  preload() {
    const { width, height } = this.scale;
    const label = this.add
      .text(width / 2, height / 2, "Carregando…", {
        fontFamily: "monospace",
        fontSize: "18px",
        color: "#ffffff",
      })
      .setOrigin(0.5);
    this.load.on("complete", () => label.destroy());

    // Dungeon (Dungeon Crawl Stone Soup, CC0)
    this.load.image("floor", "assets/dungeon/floor/pebble_brown0.png");
    this.load.image("wall", "assets/dungeon/wall/brick_dark_2_0.png");
    this.load.image("wall2", "assets/dungeon/wall/brick_dark_2_1.png");
    this.load.image("door_open", "assets/dungeon/door/open_door.png");
    WEAPONS.forEach((w) => this.load.image("w_" + w, `assets/dungeon/weapon/${w}.png`));
    SHIELDS.forEach((s) => this.load.image("s_" + s, `assets/dungeon/shield/${s}.png`));

    // Decoracao (DCSS, CC0): colunas, estatuas, fonte
    this.load.image("column", "assets/dungeon/decor/column.png");
    this.load.image("column2", "assets/dungeon/decor/column_crumbled.png");
    this.load.image("statue_sword", "assets/dungeon/decor/statue_sword.png");
    this.load.image("statue_axe", "assets/dungeon/decor/statue_axe.png");
    this.load.image("statue_dragon", "assets/dungeon/decor/statue_dragon.png");
    this.load.image("statue_angel", "assets/dungeon/decor/statue_angel.png");
    this.load.image("fountain", "assets/dungeon/decor/fountain.png");

    // Cripta + praia (DCSS, CC0): chao, agua, monstros, altar
    ["crypt0", "crypt1", "crypt2", "crypt3", "sand1", "sand2", "sand3", "sand4"].forEach((n) =>
      this.load.image(n, `assets/dungeon/floor/${n}.png`),
    );
    ["deep", "deep2", "shallow", "shallow2"].forEach((n) =>
      this.load.image("water_" + n, `assets/dungeon/water/${n === "deep" ? "deep_water" : n === "deep2" ? "deep_water2" : n === "shallow" ? "shallow_water" : "shallow_water2"}.png`),
    );
    const MON = [
      "bone_dragon",
      "lich",
      "ancient_lich",
      "skeletal_warrior",
      "wraith",
      "phantom",
      "eidolon",
      "curse_skull",
      "laughing_skull",
      "mummy",
      "reaper",
      "executioner",
    ];
    MON.forEach((n) => this.load.image("m_" + n, `assets/dungeon/mon/${n}.png`));
    this.load.image("altar_death", "assets/dungeon/altar/kikubaaqudgha.png");
    this.load.image("stairs_up", "assets/dungeon/gateways/stone_stairs_up.png");
    this.load.image("stairs_down", "assets/dungeon/gateways/stone_stairs_down.png");

    // Re-skin: fundos PINTADOS dos 3 andares (Gemini/nano banana). Usados quando o flag
    // paintedMap está on (default). Cada um já vem no tamanho exato do andar.
    this.load.image("painted_beach", "assets/painted/beach.webp");
    this.load.image("painted_office", "assets/painted/office.webp");
    this.load.image("painted_crypt", "assets/painted/crypt.webp");
    // Copa das palmeiras da praia (só as folhas, fundo transparente): overlay ACIMA do
    // personagem, pra ele passar POR BAIXO das folhas (o tronco colide; a copa não).
    this.load.image("painted_canopy", "assets/painted/canopy.webp");

    // Personagens (LPC, CC-BY-SA) — sheets 9x4 de 64px (caminhada nas 4 direcoes)
    CHARACTERS.forEach((c) =>
      this.load.spritesheet(charKey(c.index), `assets/chars/char${c.index}.png`, {
        frameWidth: 64,
        frameHeight: 64,
      }),
    );
  }

  async create() {
    // Busca os feature flags da gamificacao (GET /config) ANTES de qualquer feature agir.
    // Se falhar, getFlags() devolve tudo ligado (default do servidor) — boot nao trava.
    await loadConfig();
    // Em dev, deixa os flags inspecionaveis no console (window.__gam.flags).
    registerGam({ flags: getFlags, reloadConfig: loadConfig });
    // Enfeite da época: só agora dá pra saber qual (os flags chegam por rede, depois do
    // preload). Fora da época ninguém baixa essa arte.
    const { theme } = getFlags();
    if (theme) await this.loadTheme(theme);
    console.log("[BootScene] assets carregados -> seleção", getFlags());
    this.scene.start("select");
  }

  /**
   * Baixa a arte da época. NUNCA trava o boot: se algum arquivo faltar, segue sem ele. A cena
   * testa cada textura antes de usar e cai no visual normal.
   */
  private loadTheme(theme: Exclude<Theme, "">): Promise<void> {
    return new Promise((resolve) => {
      for (const f of ["beach", "office", "crypt", "canopy"]) {
        this.load.image(`painted_${f}_${theme}`, `assets/painted/${f}_${theme}.webp`);
      }
      for (const n of THEME_PROPS[theme]) {
        const url = `assets/${theme}/${n}.png`;
        if (n === "numeros") this.load.spritesheet(`${theme}_${n}`, url, { frameWidth: 30, frameHeight: 40 }); // 0 a 9
        else this.load.image(`${theme}_${n}`, url);
      }
      this.load.once("complete", () => resolve());
      this.load.on("loaderror", (f: { key?: string }) => console.warn(`[${theme}] asset faltando:`, f?.key));
      this.load.start();
    });
  }
}
