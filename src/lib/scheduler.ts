import { env } from "./env.js";
import { releaseExpiredReservations } from "./reservations.js";
import { runBackup } from "./backup.js";

const timers: NodeJS.Timeout[] = [];

/**
 * Start background jobs:
 *   • release expired online cart holds (every 60s), and
 *   • automated DB backup (every BACKUP_INTERVAL_HOURS, default 24h).
 */
export function startSchedulers() {
  // Reservation sweeper.
  timers.push(
    setInterval(() => {
      releaseExpiredReservations()
        .then((n) => { if (n > 0) console.log(`[reservations] auto-released ${n} expired hold(s)`); })
        .catch((e) => console.error("[reservations] sweep failed:", e));
    }, 60_000),
  );

  // Automated backups.
  if (env.backupEnabled) {
    const everyMs = Math.max(1, env.backupIntervalHours) * 60 * 60 * 1000;
    const tick = () => runBackup().catch((e) => console.error("[backup] failed:", e));
    timers.push(setInterval(tick, everyMs));
    console.log(`[scheduler] automated backups every ${env.backupIntervalHours}h → ${env.backupDir}`);
  }
  console.log("[scheduler] reservation sweeper running (60s)");
}

export function stopSchedulers() {
  timers.forEach(clearInterval);
  timers.length = 0;
}
