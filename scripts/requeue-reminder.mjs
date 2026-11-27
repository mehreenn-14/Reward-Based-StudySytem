import { createPool } from '../dist/server/data-access/db.js';
import { ConsoleEmailService, createReminderService } from '../dist/server/reminder/index.js';
import { SystemClock } from '../dist/server/shared/clock.js';
import { getAppConfig, loadEnvFileIfExists } from '../dist/server/shared/config.js';

/**
 * Operator utility for reminder alerts and requeueing (ADR-005).
 * No admin dashboard is built; operators use this CLI script directly.
 *
 * Usage:
 *   npm run reminders:requeue -- <scheduled_reminder_id>
 *   npm run reminders:requeue -- --alerts
 */
async function main() {
  const arg = process.argv[2]?.trim();
  if (!arg) {
    console.error('Usage:');
    console.error('  npm run reminders:requeue -- <scheduled_reminder_id>');
    console.error('  npm run reminders:requeue -- --alerts');
    process.exitCode = 1;
    return;
  }

  loadEnvFileIfExists();
  const config = getAppConfig();
  const pool = createPool(config.databaseUrl);

  try {
    const reminderService = createReminderService({
      pool,
      emailService: new ConsoleEmailService(),
      clock: new SystemClock(),
    });

    if (arg === '--alerts') {
      const alerts = await reminderService.listAlerts();
      if (alerts.length === 0) {
        console.log('No system alerts recorded.');
      } else {
        for (const alert of alerts) {
          console.log(`${alert.createdAt} [${alert.kind}] (${alert.id}) ${alert.detail}`);
        }
      }
      return;
    }

    const requeued = await reminderService.requeueReminder(arg);
    if (!requeued) {
      console.error(
        `Reminder "${arg}" was not requeued (not found or not in FAILED_PERMANENT/EXPIRED state).`,
      );
      process.exitCode = 1;
      return;
    }

    console.log(`Reminder "${arg}" requeued (state=SCHEDULED, attempts=0).`);
  } finally {
    await pool.end();
  }
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'Operator command failed');
  process.exit(1);
});
