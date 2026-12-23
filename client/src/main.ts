import Phaser from "phaser";
import { BootScene } from "./scenes/BootScene";
import { CharacterSelectScene } from "./scenes/CharacterSelectScene";
import { OfficeScene } from "./scenes/OfficeScene";
import { shareStage } from "./ui/stage";

const config: Phaser.Types.Core.GameConfig = {
  type: Phaser.AUTO,
  parent: "game",
  backgroundColor: "#15131d",
  pixelArt: true,
  scale: {
    mode: Phaser.Scale.RESIZE,
    width: "100%",
    height: "100%",
  },
  physics: {
    default: "arcade",
    arcade: { debug: false },
  },
  dom: {
    createContainer: true,
  },
  render: {
    preserveDrawingBuffer: true,
  },
  scene: [BootScene, CharacterSelectScene, OfficeScene],
};

const game = new Phaser.Game(config);
// Dividiu/arrastou o palco: o Phaser se remede no próximo passo, no MESMO frame em que
// redesenha (redimensionar o canvas fora do passo pisca, porque limpa a imagem).
shareStage.onLayout = () => {
  game.scale.dirty = true;
};
// O Phaser pode atualizar a medida do contêiner sem redimensionar o canvas (mudança que cai
// no meio do próprio ajuste) e aí nunca mais corrige. Confere a cada passo, custa 2 comparações.
game.events.on(Phaser.Core.Events.PRE_STEP, () => {
  const { parentSize, width, height } = game.scale;
  if (parentSize.width !== width || parentSize.height !== height) game.scale.refresh();
});
(window as Window & { game?: Phaser.Game }).game = game;
