import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import * as path from "path";

/**
 * Quem mexeu no cofre e quando. Uma linha JSON por ação, só com cliente/serviço:
 * NUNCA usuário, senha, link ou nota.
 */
export type VaultAction = "viu" | "criou" | "alterou" | "apagou" | "importou";
export type VaultLogEntry = { ts: number; who: string; action: VaultAction; client: string; service: string };

const DIR = process.env.BOARD_DIR || path.join(process.cwd(), "data");
const FILE = path.join(DIR, "vault-log.jsonl");
const MAX_BYTES = 1_000_000;

export function logVault(who: string, action: VaultAction, client: string, service: string): void {
  const e: VaultLogEntry = { ts: Date.now(), who, action, client, service };
  try {
    mkdirSync(DIR, { recursive: true });
    appendFileSync(FILE, JSON.stringify(e) + "\n", "utf8");
    if (statSync(FILE).size > MAX_BYTES) trim();
  } catch (err) {
    console.error("[vault] erro ao registrar acesso:", (err as Error)?.message ?? err);
  }
}

/** Passou do teto: fica com a metade mais nova. */
function trim(): void {
  const lines = readFileSync(FILE, "utf8").trimEnd().split("\n");
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, lines.slice(lines.length >> 1).join("\n") + "\n", "utf8");
  renameSync(tmp, FILE);
}

/** Últimas `limit` ações, da mais nova pra mais antiga. */
export function readVaultLog(limit = 200): VaultLogEntry[] {
  try {
    return readFileSync(FILE, "utf8")
      .trimEnd()
      .split("\n")
      .slice(-limit)
      .reverse()
      .map((l) => JSON.parse(l) as VaultLogEntry);
  } catch {
    return [];
  }
}
