/**
 * Automated DB backup via pg_dump. Runs in two ways:
 *   • on a schedule from inside the server (see scheduler.ts), and
 *   • on demand from the CLI: `npm run db:backup`
 * Keeps the last BACKUP_RETENTION_DAYS dumps; deletes older ones.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "./env.js";

const exec = promisify(execFile);

export async function runBackup(): Promise<string> {
  await mkdir(env.backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outFile = path.join(env.backupDir, `av_inventory_${stamp}.dump`);
  const u = new URL(env.databaseUrl);
  const dbUser = decodeURIComponent(u.username);
  const dbName = u.pathname.slice(1);

  // -Fc = compressed custom format. Dump through the Docker container when
  // configured (so the pg_dump version matches the server), else host pg_dump.
  if (env.backupPgContainer) {
    const { stdout } = await exec(
      "docker",
      ["exec", env.backupPgContainer, "pg_dump", "-U", dbUser, "-Fc", dbName],
      { encoding: "buffer", maxBuffer: 1 << 30 },
    );
    await writeFile(outFile, stdout);
  } else {
    await exec("pg_dump", ["-Fc", "-d", env.databaseUrl, "-f", outFile]);
  }
  console.log(`[backup] written: ${outFile}`);

  await pruneOld();
  return outFile;
}

export interface BackupInfo {
  lastBackupAt: string | null; // ISO timestamp of the newest dump, or null
  lastBackupFile: string | null;
  lastBackupBytes: number | null;
  count: number;
}

/** Inspect the backup directory: when the last dump ran and how many exist. */
export async function lastBackupInfo(): Promise<BackupInfo> {
  const files = await readdir(env.backupDir).catch(() => [] as string[]);
  const dumps = files.filter((f) => f.endsWith(".dump"));
  let newest: { file: string; mtimeMs: number; size: number } | null = null;
  for (const f of dumps) {
    const s = await stat(path.join(env.backupDir, f)).catch(() => null);
    if (!s) continue;
    if (!newest || s.mtimeMs > newest.mtimeMs) newest = { file: f, mtimeMs: s.mtimeMs, size: s.size };
  }
  return {
    lastBackupAt: newest ? new Date(newest.mtimeMs).toISOString() : null,
    lastBackupFile: newest?.file ?? null,
    lastBackupBytes: newest?.size ?? null,
    count: dumps.length,
  };
}

async function pruneOld() {
  const cutoff = Date.now() - env.backupRetentionDays * 24 * 60 * 60 * 1000;
  const files = await readdir(env.backupDir).catch(() => [] as string[]);
  for (const f of files) {
    if (!f.endsWith(".dump")) continue;
    const full = path.join(env.backupDir, f);
    const s = await stat(full);
    if (s.mtimeMs < cutoff) {
      await unlink(full);
      console.log(`[backup] pruned old: ${f}`);
    }
  }
}

// CLI entrypoint: run directly with `tsx src/lib/backup.ts`.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runBackup().catch((e) => {
    console.error("Backup failed:", e);
    process.exit(1);
  });
}
