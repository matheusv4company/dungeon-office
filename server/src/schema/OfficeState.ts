import { Schema, type, MapSchema } from "@colyseus/schema";
import { Player } from "./Player";
import { Task } from "./Task";

export class OfficeState extends Schema {
  @type({ map: Player }) players = new MapSchema<Player>();
  /** board do kanban (gestor de tarefas) — sincronizado ao vivo, persistido em disco */
  @type({ map: Task }) tasks = new MapSchema<Task>();
  /** cor (hex) por cliente — gerenciada pelo usuario; chips usam isso (senao auto) */
  @type({ map: "string" }) clientColors = new MapSchema<string>();
  /** cor (hex) por membro do time — mesma ideia do clientColors, p/ responsaveis */
  @type({ map: "string" }) memberColors = new MapSchema<string>();
  // --- daily em andamento: todo mundo com o gestor aberto segue a MESMA pessoa ---
  @type("number") dailyStart = 0; // ms do começo; 0 = não há daily
  @type("string") dailyBy = ""; // quem começou
  @type("string") dailyOrder = ""; // a roda, na ordem (nomes separados por \n); fixa do começo ao fim
  @type("string") dailyWho = ""; // de quem é a vez
  @type("number") dailyAt = 0; // desde quando é a vez dela
  @type("number") dailySince = 0; // "feito desde": o começo da daily anterior
}
