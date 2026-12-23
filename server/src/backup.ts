import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "fs";
import * as path from "path";
import { todayBR } from "./util/dates";

/**
 * Cópia diária dos dados dentro do próprio volume (data/backups/AAAA-MM-DD), guardando 14 dias.
 * Protege de edição errada, arquivo corrompido e bug nosso. NÃO protege de perder o servidor:
 * pra isso a cópia precisa ir pra fora da VPS.
 */
const DIR = process.env.BOARD_DIR || path.join(process.cwd(), "data");
const ROOT = path.join(DIR, "backups");
const FILES = ["board.json", "progress.json", "vault.json", "vault-log.jsonl", "meetings.json"];
const KEEP = 14;

/** Faz a cópia de hoje se ainda não existe. Nunca lança: backup não pode derrubar o servidor. */
export function dailyBackup(): void {
  try {
    const dest = path.join(ROOT, todayBR());
    if (existsSync(dest)) return;
    const files = FILES.filter((f) => existsSync(path.join(DIR, f)));
    if (!files.length) return;
    const tmp = `${dest}.tmp`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    for (const f of files) copyFileSync(path.join(DIR, f), path.join(tmp, f));
    renameSync(tmp, dest); // só aparece com o nome final depois de completa
    const old = listBackups().slice(0, -KEEP);
    for (const d of old) rmSync(path.join(ROOT, d), { recursive: true, force: true });
    console.log(`[backup] cópia de ${path.basename(dest)} pronta (${files.length} arquivos)`);
  } catch (e) {
    console.error("[backup] falhou:", (e as Error)?.message ?? e);
  }
}

/** Dias com cópia, do mais antigo pro mais novo. */
export function listBackups(): string[] {
  try {
    return readdirSync(ROOT)
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort();
  } catch {
    return [];
  }
}
