import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = path.resolve(process.cwd(), 'src');

const SERVICE_MODULES = [
  'user',
  'economy',
  'task',
  'study',
  'reward',
  'challenge',
  'reminder',
  'wall-note',
] as const;

type ServiceModule = (typeof SERVICE_MODULES)[number];

/**
 * Exclusive table write ownership (AGENTS.md §3, ADR-001, ADR-003 rev 4).
 */
const OWNED_TABLES: Record<ServiceModule, readonly string[]> = {
  user: ['user_profiles'],
  economy: ['wallets', 'economy_transactions'],
  task: ['tasks'],
  study: ['study_sessions', 'study_segments', 'study_payments', 'streak_settings'],
  reward: ['rewards', 'long_term_goals'],
  challenge: ['challenges'],
  reminder: ['reminder_schedules', 'scheduled_reminders', 'system_alerts'],
  'wall-note': ['wall_notes'],
};

const ALL_DOMAIN_TABLES = new Set(Object.values(OWNED_TABLES).flat());

/**
 * Allowed service-to-service dependencies (AGENTS.md §4, ADR-001).
 * Every service except `economy` (leaf) may call `reminder` for `recordAlert`.
 */
const ALLOWED_SERVICE_IMPORTS: Record<ServiceModule, readonly ServiceModule[]> = {
  user: ['economy', 'task', 'study', 'reward', 'challenge', 'reminder', 'wall-note'],
  economy: [],
  task: ['economy', 'reminder'],
  study: ['economy', 'reminder'],
  reward: ['economy', 'reminder'],
  challenge: ['economy', 'reminder'],
  reminder: [],
  'wall-note': [],
};

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results;
}

function extractImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const staticImportRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicImportRe = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

  for (const match of source.matchAll(staticImportRe)) {
    if (match[1]) specs.push(match[1]);
  }
  for (const match of source.matchAll(dynamicImportRe)) {
    if (match[1]) specs.push(match[1]);
  }
  return specs;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function extractSqlWrittenTables(source: string): string[] {
  const cleaned = stripComments(source);
  const writeRe =
    /\b(?:INSERT\s+INTO|UPDATE(?:\s+ONLY)?|DELETE\s+FROM(?:\s+ONLY)?|TRUNCATE(?:\s+TABLE)?)\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi;
  const tables: string[] = [];
  for (const match of cleaned.matchAll(writeRe)) {
    const table = match[1]?.toLowerCase();
    if (table && ALL_DOMAIN_TABLES.has(table)) {
      tables.push(table);
    }
  }
  return tables;
}

function extractSqlReferencedTables(source: string): string[] {
  const cleaned = stripComments(source);
  const refRe =
    /\b(?:FROM|JOIN|INSERT\s+INTO|UPDATE(?:\s+ONLY)?|DELETE\s+FROM(?:\s+ONLY)?|TRUNCATE(?:\s+TABLE)?)\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi;
  const tables: string[] = [];
  for (const match of cleaned.matchAll(refRe)) {
    const table = match[1]?.toLowerCase();
    if (table && ALL_DOMAIN_TABLES.has(table)) {
      tables.push(table);
    }
  }
  return tables;
}

function resolveRelativeTarget(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) {
    return null;
  }
  const normalized = specifier.replace(/\.js$/, '.ts');
  return path.resolve(path.dirname(fromFile), normalized);
}

function topLevelAreaOf(absPath: string): string | null {
  const rel = path.relative(SRC_ROOT, absPath);
  if (rel.startsWith('..')) {
    return null;
  }
  const firstSegment = rel.split(path.sep)[0];
  return firstSegment ?? null;
}

function isServiceModule(area: string | null): area is ServiceModule {
  return area !== null && (SERVICE_MODULES as readonly string[]).includes(area);
}

function checkFileViolations(filePath: string, source: string): string[] {
  const violations: string[] = [];
  const relFile = path.relative(SRC_ROOT, filePath).replace(/\\/g, '/');
  const area = topLevelAreaOf(filePath);
  const imports = extractImportSpecifiers(source);

  // Rule 0: Supabase SDK is encapsulated strictly inside src/user/ (ADR-005, S1)
  if (area !== 'user') {
    for (const spec of imports) {
      if (spec === '@supabase/supabase-js' || spec.startsWith('@supabase/')) {
        violations.push(`${relFile}: only src/user may import "${spec}"`);
      }
    }
  }

  // Rule 1: Presentation never imports repositories, data-access, or pg directly
  if (area === 'presentation') {
    for (const spec of imports) {
      if (spec === 'pg' || spec.startsWith('pg/')) {
        violations.push(`${relFile}: presentation must not import "${spec}"`);
        continue;
      }
      if (/repository/i.test(spec)) {
        violations.push(`${relFile}: presentation must not import repository "${spec}"`);
      }
      const target = resolveRelativeTarget(filePath, spec);
      if (target && topLevelAreaOf(target) === 'data-access') {
        violations.push(`${relFile}: presentation must not import data-access ("${spec}")`);
      }
    }

    for (const table of extractSqlWrittenTables(source)) {
      violations.push(`${relFile}: presentation must not contain SQL writes to "${table}"`);
    }
  }

  // Rule 2, 3, 4: Service layer rules
  if (isServiceModule(area)) {
    const allowedTargets = new Set<ServiceModule>(ALLOWED_SERVICE_IMPORTS[area]);
    const ownedTables = new Set<string>(OWNED_TABLES[area]);

    for (const spec of imports) {
      const target = resolveRelativeTarget(filePath, spec);
      if (!target) {
        continue;
      }
      const targetArea = topLevelAreaOf(target);

      // Services never import Presentation
      if (targetArea === 'presentation') {
        violations.push(`${relFile}: service "${area}" must not import presentation ("${spec}")`);
        continue;
      }

      // Cross-service imports must be in AGENTS.md §4 table and go through public index
      if (isServiceModule(targetArea) && targetArea !== area) {
        if (!allowedTargets.has(targetArea)) {
          violations.push(
            `${relFile}: forbidden service-to-service call "${area}" -> "${targetArea}" ("${spec}")`,
          );
        }

        const relWithinTarget = path
          .relative(path.join(SRC_ROOT, targetArea), target)
          .replace(/\\/g, '/');
        if (relWithinTarget !== 'index.ts' && relWithinTarget !== '') {
          violations.push(
            `${relFile}: cross-service import "${spec}" must target "${targetArea}/index.js", not internal file "${relWithinTarget}"`,
          );
        }
      }
    }

    // Exclusive table write ownership
    for (const table of extractSqlWrittenTables(source)) {
      if (!ownedTables.has(table)) {
        violations.push(
          `${relFile}: service "${area}" must not write to table "${table}" (owned elsewhere)`,
        );
      }
    }
  }

  return violations;
}

describe('Architecture boundaries (ADR-001, AGENTS.md §3 & §4)', () => {
  it('enforces layer rules, allowed service-to-service calls, and table ownership across src/', () => {
    const files = collectTsFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(0);

    const allViolations: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      allViolations.push(...checkFileViolations(file, content));
    }

    expect(allViolations).toEqual([]);
  });

  it('catches a controller importing a repository or data-access', () => {
    const fakeController = path.join(SRC_ROOT, 'presentation', 'controllers', 'bad.controller.ts');
    const violations = checkFileViolations(
      fakeController,
      `import { createPool } from '../../data-access/db.js';\nimport { taskRepo } from '../../task/task.repository.js';`,
    );
    expect(violations).toHaveLength(2);
  });

  it('catches forbidden service-to-service imports (including economy calling any service and challenge calling user)', () => {
    const badEconomy = path.join(SRC_ROOT, 'economy', 'bad.service.ts');
    expect(
      checkFileViolations(badEconomy, `import { recordAlert } from '../reminder/index.js';`),
    ).toHaveLength(1);

    const badChallenge = path.join(SRC_ROOT, 'challenge', 'bad.service.ts');
    expect(
      checkFileViolations(badChallenge, `import { lookupUser } from '../user/index.js';`),
    ).toHaveLength(1);

    const badInternal = path.join(SRC_ROOT, 'task', 'bad.service.ts');
    expect(
      checkFileViolations(badInternal, `import { repo } from '../economy/economy.repository.js';`),
    ).toHaveLength(1);

    const badTaskCallsUser = path.join(SRC_ROOT, 'task', 'bad-user-call.service.ts');
    expect(
      checkFileViolations(badTaskCallsUser, `import { UserService } from '../user/index.js';`),
    ).toHaveLength(1);
  });

  it('catches a service writing to a table it does not own', () => {
    const badTask = path.join(SRC_ROOT, 'task', 'task.repository.ts');
    const violations = checkFileViolations(
      badTask,
      `const sql = 'UPDATE wallets SET coins_balance = coins_balance + 10 WHERE user_id = $1';`,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/must not write to table "wallets"/);
  });

  it('allows UserService to call EconomyService and ReminderService through public index only, and isolates @supabase/supabase-js to src/user', () => {
    const goodUser = path.join(SRC_ROOT, 'user', 'user.service.ts');
    expect(
      checkFileViolations(
        goodUser,
        `import type { EconomyService } from '../economy/index.js';\nimport type { ReminderService } from '../reminder/index.js';`,
      ),
    ).toEqual([]);

    const badUserInternal = path.join(SRC_ROOT, 'user', 'user.service.ts');
    expect(
      checkFileViolations(
        badUserInternal,
        `import { InMemoryEconomyService } from '../economy/economy.stub.js';`,
      ),
    ).toHaveLength(1);

    const badPresentationSupabase = path.join(
      SRC_ROOT,
      'presentation',
      'controllers',
      'bad.controller.ts',
    );
    expect(
      checkFileViolations(
        badPresentationSupabase,
        `import { createClient } from '@supabase/supabase-js';`,
      ),
    ).toHaveLength(1);
  });

  it('enforces TaskService dependency rules: may call only EconomyService via public index and never other disallowed services or economy internals (S3, ADR-001)', () => {
    const taskServiceFile = path.join(SRC_ROOT, 'task', 'task.service.ts');

    // Allowed: importing EconomyService through public economy/index.js
    expect(
      checkFileViolations(
        taskServiceFile,
        `import type { EconomyService } from '../economy/index.js';`,
      ),
    ).toEqual([]);

    // Forbidden: importing Economy internals (stub, interface file, repository)
    expect(
      checkFileViolations(
        taskServiceFile,
        `import { InMemoryEconomyService } from '../economy/economy.stub.js';`,
      ),
    ).toHaveLength(1);

    // Forbidden: calling UserService, StudyService, RewardService, or ChallengeService
    for (const forbidden of ['user', 'study', 'reward', 'challenge']) {
      expect(
        checkFileViolations(
          taskServiceFile,
          `import { something } from '../${forbidden}/index.js';`,
        ),
      ).toHaveLength(1);
    }

    // Actual src/task/* files currently import only economy among all service modules
    const taskFiles = collectTsFiles(path.join(SRC_ROOT, 'task'));
    const importedServices = new Set<ServiceModule>();
    for (const file of taskFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = resolveRelativeTarget(file, spec);
        if (!target) continue;
        const targetArea = topLevelAreaOf(target);
        if (isServiceModule(targetArea) && targetArea !== 'task') {
          importedServices.add(targetArea);
        }
      }
    }
    expect(Array.from(importedServices)).toEqual(['economy']);
  });

  it('enforces RewardService dependency rules and exclusive rewards table ownership (S8, S9, ADR-001, ADR-002, FR-008, FR-013, BR-016)', () => {
    const rewardServiceFile = path.join(SRC_ROOT, 'reward', 'reward.service.ts');

    // Allowed: reward module importing EconomyService through public economy/index.js
    expect(
      checkFileViolations(
        rewardServiceFile,
        `import type { EconomyService } from '../economy/index.js';`,
      ),
    ).toEqual([]);

    // Forbidden: reward module importing task, study, challenge, or user
    for (const forbidden of ['task', 'study', 'challenge', 'user']) {
      expect(
        checkFileViolations(
          rewardServiceFile,
          `import { something } from '../${forbidden}/index.js';`,
        ),
      ).toHaveLength(1);
    }

    // Forbidden: importing economy internals (stub, service, repository) instead of public index
    for (const internal of ['economy.stub.js', 'economy.service.js', 'economy.repository.js']) {
      expect(
        checkFileViolations(
          rewardServiceFile,
          `import { internalThing } from '../economy/${internal}';`,
        ),
      ).toHaveLength(1);
    }

    // Forbidden: reward module writing to wallets or economy_transactions
    expect(
      checkFileViolations(
        path.join(SRC_ROOT, 'reward', 'reward.repository.ts'),
        `const sql = 'UPDATE wallets SET coins_balance = coins_balance - 10 WHERE user_id = $1';`,
      ),
    ).toHaveLength(1);
    expect(
      checkFileViolations(
        path.join(SRC_ROOT, 'reward', 'reward.repository.ts'),
        `const sql = 'INSERT INTO economy_transactions (user_id, kind) VALUES ($1, $2)';`,
      ),
    ).toHaveLength(1);

    // Forbidden: any other service or presentation writing to the rewards table
    for (const other of ['user', 'economy', 'task', 'study', 'challenge', 'reminder']) {
      const badFile = path.join(SRC_ROOT, other, `${other}.repository.ts`);
      expect(
        checkFileViolations(badFile, `const sql = 'DELETE FROM rewards WHERE id = $1';`),
      ).toHaveLength(1);
    }
    const badController = path.join(SRC_ROOT, 'presentation', 'controllers', 'reward.controller.ts');
    expect(
      checkFileViolations(badController, `const sql = 'INSERT INTO rewards (title) VALUES ($1)';`),
    ).toHaveLength(1);

    // Actual src/reward/* files import only economy (via public index) among all service modules,
    // and never reference wallets or economy_transactions in SQL
    const rewardFiles = collectTsFiles(path.join(SRC_ROOT, 'reward'));
    expect(rewardFiles.length).toBeGreaterThan(0);
    const importedServices = new Set<ServiceModule>();
    for (const file of rewardFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = resolveRelativeTarget(file, spec);
        if (!target) continue;
        const targetArea = topLevelAreaOf(target);
        if (isServiceModule(targetArea) && targetArea !== 'reward') {
          importedServices.add(targetArea);
        }
      }
      const referencedTables = extractSqlReferencedTables(content);
      expect(referencedTables).not.toContain('wallets');
      expect(referencedTables).not.toContain('economy_transactions');
    }
    expect(Array.from(importedServices)).toEqual(['economy']);

    // Only src/reward may touch (read or write) the rewards table anywhere in src/
    const allSrcFiles = collectTsFiles(SRC_ROOT);
    const nonRewardTouchers: string[] = [];
    for (const file of allSrcFiles) {
      if (topLevelAreaOf(file) === 'reward') {
        continue;
      }
      const content = fs.readFileSync(file, 'utf8');
      if (extractSqlReferencedTables(content).includes('rewards')) {
        nonRewardTouchers.push(path.relative(SRC_ROOT, file).replace(/\\/g, '/'));
      }
    }
    expect(nonRewardTouchers).toEqual([]);

    // Sanity check that extractSqlReferencedTables detects reads and writes of rewards
    expect(extractSqlReferencedTables(`SELECT id FROM rewards WHERE user_id = $1`)).toEqual([
      'rewards',
    ]);
    expect(extractSqlReferencedTables(`UPDATE rewards SET cost = 20 WHERE id = $1`)).toEqual([
      'rewards',
    ]);

    // Composition root wires PgEconomyService into createRewardService
    const indexContent = fs.readFileSync(path.join(SRC_ROOT, 'index.ts'), 'utf8');
    expect(indexContent).toContain('createRewardService({ pool, economyService })');
  });

  it('enforces exclusive long_term_goals ownership and zero Economy imports for goals (S10, ADR-001, FR-014, AC-017)', () => {
    // Forbidden: any other service or presentation writing to long_term_goals
    for (const other of ['user', 'economy', 'task', 'study', 'challenge', 'reminder']) {
      const badFile = path.join(SRC_ROOT, other, `${other}.repository.ts`);
      expect(
        checkFileViolations(badFile, `const sql = 'DELETE FROM long_term_goals WHERE id = $1';`),
      ).toHaveLength(1);
    }
    const badController = path.join(SRC_ROOT, 'presentation', 'controllers', 'goal.controller.ts');
    expect(
      checkFileViolations(
        badController,
        `const sql = 'INSERT INTO long_term_goals (user_id, text) VALUES ($1, $2)';`,
      ),
    ).toHaveLength(1);

    // Goal repository specifically never imports economy or any other service module
    const goalRepoFile = path.join(SRC_ROOT, 'reward', 'goal.repository.ts');
    const goalRepoContent = fs.readFileSync(goalRepoFile, 'utf8');
    for (const spec of extractImportSpecifiers(goalRepoContent)) {
      const target = resolveRelativeTarget(goalRepoFile, spec);
      if (!target) continue;
      const targetArea = topLevelAreaOf(target);
      expect(isServiceModule(targetArea) && targetArea !== 'reward').toBe(false);
    }

    // Only src/reward may touch (read or write) long_term_goals anywhere in src/
    const allSrcFiles = collectTsFiles(SRC_ROOT);
    const nonRewardTouchers: string[] = [];
    for (const file of allSrcFiles) {
      if (topLevelAreaOf(file) === 'reward') {
        continue;
      }
      const content = fs.readFileSync(file, 'utf8');
      if (extractSqlReferencedTables(content).includes('long_term_goals')) {
        nonRewardTouchers.push(path.relative(SRC_ROOT, file).replace(/\\/g, '/'));
      }
    }
    expect(nonRewardTouchers).toEqual([]);

    // Sanity check that extractSqlReferencedTables detects reads and writes of long_term_goals
    expect(
      extractSqlReferencedTables(`SELECT id FROM long_term_goals WHERE user_id = $1`),
    ).toEqual(['long_term_goals']);
    expect(
      extractSqlReferencedTables(`UPDATE long_term_goals SET text = $1 WHERE id = $2`),
    ).toEqual(['long_term_goals']);
  });

  it('enforces ReminderService boundaries: only ReminderService uses EmailService and only src/reminder touches reminder tables (S13, ADR-001, ADR-005)', () => {
    const reminderTables = ['reminder_schedules', 'scheduled_reminders', 'system_alerts'] as const;

    // Forbidden: reminder module importing any other service module
    const reminderServiceFile = path.join(SRC_ROOT, 'reminder', 'reminder.service.ts');
    for (const forbidden of ['user', 'economy', 'task', 'study', 'reward', 'challenge']) {
      expect(
        checkFileViolations(
          reminderServiceFile,
          `import { something } from '../${forbidden}/index.js';`,
        ),
      ).toHaveLength(1);
    }

    // Forbidden: any other service or presentation writing to reminder tables
    for (const table of reminderTables) {
      for (const other of ['user', 'economy', 'task', 'study', 'reward', 'challenge']) {
        const badFile = path.join(SRC_ROOT, other, `${other}.repository.ts`);
        expect(
          checkFileViolations(badFile, `const sql = 'INSERT INTO ${table} (id) VALUES ($1)';`),
        ).toHaveLength(1);
      }
      const badController = path.join(
        SRC_ROOT,
        'presentation',
        'controllers',
        'reminder.controller.ts',
      );
      expect(
        checkFileViolations(badController, `const sql = 'DELETE FROM ${table} WHERE id = $1';`),
      ).toHaveLength(1);
    }

    // Actual src/reminder/* files import zero other service modules
    const reminderFiles = collectTsFiles(path.join(SRC_ROOT, 'reminder'));
    expect(reminderFiles.length).toBeGreaterThan(0);
    const importedServices = new Set<ServiceModule>();
    for (const file of reminderFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = resolveRelativeTarget(file, spec);
        if (!target) continue;
        const targetArea = topLevelAreaOf(target);
        if (isServiceModule(targetArea) && targetArea !== 'reminder') {
          importedServices.add(targetArea);
        }
      }
    }
    expect(Array.from(importedServices)).toEqual([]);

    // Only src/reminder may touch (read or write) reminder_schedules, scheduled_reminders, or system_alerts anywhere in src/
    const allSrcFiles = collectTsFiles(SRC_ROOT);
    const nonReminderTableTouchers: string[] = [];
    for (const file of allSrcFiles) {
      if (topLevelAreaOf(file) === 'reminder') {
        continue;
      }
      const content = fs.readFileSync(file, 'utf8');
      const referenced = extractSqlReferencedTables(content);
      for (const table of reminderTables) {
        if (referenced.includes(table)) {
          nonReminderTableTouchers.push(`${path.relative(SRC_ROOT, file).replace(/\\/g, '/')}:${table}`);
        }
      }
    }
    expect(nonReminderTableTouchers).toEqual([]);

    // Only src/reminder (plus composition root src/index.ts wiring adapter choice) may reference EmailService or Brevo API
    const nonReminderEmailUsers: string[] = [];
    for (const file of allSrcFiles) {
      const rel = path.relative(SRC_ROOT, file).replace(/\\/g, '/');
      if (topLevelAreaOf(file) === 'reminder' || rel === 'index.ts') {
        continue;
      }
      const content = stripComments(fs.readFileSync(file, 'utf8'));
      if (/\b(?:EmailService|BrevoEmailService|ConsoleEmailService|EmailSendError)\b|api\.brevo\.com/.test(content)) {
        nonReminderEmailUsers.push(rel);
      }
    }
    expect(nonReminderEmailUsers).toEqual([]);

    // Reminder worker in presentation never imports repositories, data-access, pg, or email adapters
    const workerFile = path.join(SRC_ROOT, 'presentation', 'workers', 'reminder.worker.ts');
    const workerContent = fs.readFileSync(workerFile, 'utf8');
    expect(checkFileViolations(workerFile, workerContent)).toEqual([]);
    expect(extractSqlReferencedTables(workerContent)).toEqual([]);
  });

  it('enforces EconomyService leaf boundary, exclusive wallet/ledger write ownership, wallet controller isolation, and PgEconomyService wiring in src/index.ts (S4, ADR-001, ADR-002)', () => {
    // src/economy/* imports zero other service modules (it is a leaf)
    const economyFiles = collectTsFiles(path.join(SRC_ROOT, 'economy'));
    expect(economyFiles.length).toBeGreaterThan(0);
    const importedServices = new Set<ServiceModule>();
    for (const file of economyFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = resolveRelativeTarget(file, spec);
        if (!target) continue;
        const targetArea = topLevelAreaOf(target);
        if (isServiceModule(targetArea) && targetArea !== 'economy') {
          importedServices.add(targetArea);
        }
      }
    }
    expect(Array.from(importedServices)).toEqual([]);

    // Only src/economy may write wallets or economy_transactions anywhere in src/
    const allSrcFiles = collectTsFiles(SRC_ROOT);
    const nonEconomyWriters: string[] = [];
    for (const file of allSrcFiles) {
      if (topLevelAreaOf(file) === 'economy') {
        continue;
      }
      const content = fs.readFileSync(file, 'utf8');
      for (const table of extractSqlWrittenTables(content)) {
        if (table === 'wallets' || table === 'economy_transactions') {
          nonEconomyWriters.push(`${path.relative(SRC_ROOT, file).replace(/\\/g, '/')}:${table}`);
        }
      }
    }
    expect(nonEconomyWriters).toEqual([]);

    // Wallet controller obeys presentation rules and contains no SQL
    const walletControllerFile = path.join(
      SRC_ROOT,
      'presentation',
      'controllers',
      'wallet.controller.ts',
    );
    const walletControllerContent = fs.readFileSync(walletControllerFile, 'utf8');
    expect(checkFileViolations(walletControllerFile, walletControllerContent)).toEqual([]);
    expect(extractSqlReferencedTables(walletControllerContent)).toEqual([]);

    // Running application entry point wires PgEconomyService (no stub, no TODO(S4))
    const indexContent = fs.readFileSync(path.join(SRC_ROOT, 'index.ts'), 'utf8');
    expect(indexContent).toContain('PgEconomyService');
    expect(indexContent).not.toContain('InMemoryEconomyService');
    expect(indexContent).not.toContain('TODO(S4)');
  });

  it('enforces S11 leaderboard presentation isolation, read-only user_profiles exception, and broadcaster wiring in src/index.ts (S11, ADR-001, ADR-004)', () => {
    // Leaderboard controller and SSE broadcaster obey presentation rules and contain no SQL
    for (const relPath of [
      path.join('presentation', 'controllers', 'leaderboard.controller.ts'),
      path.join('presentation', 'sse', 'leaderboard-broadcaster.ts'),
    ]) {
      const fullPath = path.join(SRC_ROOT, relPath);
      const content = fs.readFileSync(fullPath, 'utf8');
      expect(checkFileViolations(fullPath, content)).toEqual([]);
      expect(extractSqlReferencedTables(content)).toEqual([]);
    }

    // EconomyService's ADR-001/ADR-004 exception is strictly read-only on user_profiles (no writes anywhere in src/economy)
    const economyFiles = collectTsFiles(path.join(SRC_ROOT, 'economy'));
    for (const file of economyFiles) {
      const content = fs.readFileSync(file, 'utf8');
      expect(extractSqlWrittenTables(content)).not.toContain('user_profiles');
    }

    // Running application wires LeaderboardBroadcaster with PgEconomyService and keeps real ReminderService
    const indexContent = fs.readFileSync(path.join(SRC_ROOT, 'index.ts'), 'utf8');
    expect(indexContent).toContain('LeaderboardBroadcaster');
    expect(indexContent).toContain('leaderboardBroadcaster: broadcaster');
    expect(indexContent).not.toContain('NoopReminderService');
  });

  it('enforces S15 account-deletion boundaries: allowed UserService calls, owner-only table deletes, no provider call inside a transaction, and composition-root wiring (S15, AC-024, ADR-001, ADR-002, ADR-005)', () => {
    const userServiceFile = path.join(SRC_ROOT, 'user', 'user.service.ts');

    // Allowed: UserService imports its permitted callees strictly through public service interfaces.
    expect(
      checkFileViolations(
        userServiceFile,
        [
          `import type { EconomyService } from '../economy/index.js';`,
          `import type { TaskService } from '../task/index.js';`,
          `import type { StudyService } from '../study/index.js';`,
          `import type { RewardService } from '../reward/index.js';`,
          `import type { ChallengeAccountDeletion } from '../challenge/index.js';`,
          `import type { ReminderService } from '../reminder/index.js';`,
          `import type { WallNoteService } from '../wall-note/index.js';`,
        ].join('\n'),
      ),
    ).toEqual([]);

    // Forbidden: UserService importing internal repositories or service files directly
    for (const badImport of [
      `import { TaskRepository } from '../task/task.repository.js';`,
      `import { StudyRepository } from '../study/study.repository.js';`,
      `import { RewardRepository } from '../reward/reward.repository.js';`,
      `import { ReminderRepository } from '../reminder/reminder.repository.js';`,
    ]) {
      expect(checkFileViolations(userServiceFile, badImport)).toHaveLength(1);
    }

    // Forbidden: UserService writing or deleting any table owned by another service
    for (const foreignTable of [
      'tasks',
      'study_sessions',
      'study_segments',
      'study_payments',
      'streak_settings',
      'rewards',
      'long_term_goals',
      'challenges',
      'reminder_schedules',
      'scheduled_reminders',
      'system_alerts',
      'wall_notes',
      'wallets',
      'economy_transactions',
    ]) {
      expect(
        checkFileViolations(
          path.join(SRC_ROOT, 'user', 'user.repository.ts'),
          `const sql = 'DELETE FROM ${foreignTable} WHERE user_id = $1';`,
        ),
      ).toHaveLength(1);
    }

    // Actual src/user/* files only ever write to user_profiles and never DELETE FROM user_profiles/wallets/economy_transactions
    const userFiles = collectTsFiles(path.join(SRC_ROOT, 'user'));
    for (const file of userFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const table of extractSqlWrittenTables(content)) {
        expect(table).toBe('user_profiles');
      }
      expect(stripComments(content)).not.toMatch(/\bDELETE\s+FROM\s+(?:public\.)?"?user_profiles"?/i);
    }

    // Nowhere in src/ may any code DELETE FROM user_profiles, wallets, or economy_transactions (ADR-002, ADR-005)
    const allSrcFiles = collectTsFiles(SRC_ROOT);
    for (const file of allSrcFiles) {
      const cleaned = stripComments(fs.readFileSync(file, 'utf8'));
      expect(cleaned).not.toMatch(
        /\bDELETE\s+FROM\s+(?:public\.)?"?(?:user_profiles|wallets|economy_transactions)"?/i,
      );
    }

    // Only the owning module may write (including DELETE) each domain table across src/
    const ownerByTable = new Map<string, ServiceModule>();
    for (const [owner, tables] of Object.entries(OWNED_TABLES) as Array<
      [ServiceModule, readonly string[]]
    >) {
      for (const table of tables) {
        ownerByTable.set(table, owner);
      }
    }
    for (const file of allSrcFiles) {
      const area = topLevelAreaOf(file);
      const content = fs.readFileSync(file, 'utf8');
      for (const table of extractSqlWrittenTables(content)) {
        expect(area).toBe(ownerByTable.get(table));
      }
    }

    // Static check: no authGateway.* call inside any txManager.run(...) callback in src/user/user.service.ts (ADR-001, ADR-005)
    const userServiceSource = stripComments(fs.readFileSync(userServiceFile, 'utf8'));
    let searchFrom = 0;
    while (true) {
      const idx = userServiceSource.indexOf('this.txManager.run(', searchFrom);
      if (idx === -1) break;
      let depth = 0;
      let endIdx = -1;
      for (let i = idx + 'this.txManager.run'.length; i < userServiceSource.length; i += 1) {
        const ch = userServiceSource[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            endIdx = i;
            break;
          }
        }
      }
      expect(endIdx).toBeGreaterThan(idx);
      const txBlock = userServiceSource.slice(idx, endIdx + 1);
      expect(txBlock).not.toMatch(/\bauthGateway\b/);
      searchFrom = endIdx + 1;
    }

    // Profile controller obeys presentation rules and contains no SQL
    const profileControllerFile = path.join(
      SRC_ROOT,
      'presentation',
      'controllers',
      'profile.controller.ts',
    );
    const profileControllerContent = fs.readFileSync(profileControllerFile, 'utf8');
    expect(checkFileViolations(profileControllerFile, profileControllerContent)).toEqual([]);
    expect(extractSqlReferencedTables(profileControllerContent)).toEqual([]);

    // Composition root wires real taskService, studyService, rewardService, reminderService,
    // and PendingChallengeAccountDeletion into createUserService
    const indexContent = fs.readFileSync(path.join(SRC_ROOT, 'index.ts'), 'utf8');
    expect(indexContent).toContain('taskService,');
    expect(indexContent).toContain('studyService,');
    expect(indexContent).toContain('rewardService,');
    expect(indexContent).toContain('challengeService: challengeDeletionService');
    expect(indexContent).toContain('PendingChallengeAccountDeletion');
    expect(indexContent).toContain('wallNoteService');
  });

  it('enforces WallNoteService ownership, active-profile read exception, and account-deletion integration (FR-015, BR-023, AC-024, AC-025, ADR-007)', () => {
    const repositoryFile = path.join(SRC_ROOT, 'wall-note', 'wall-note.repository.ts');
    const repositorySource = fs.readFileSync(repositoryFile, 'utf8');
    expect(checkFileViolations(repositoryFile, repositorySource)).toEqual([]);
    expect(extractSqlReferencedTables(repositorySource)).toContain('user_profiles');
    expect(extractSqlWrittenTables(repositorySource)).toEqual([
      'wall_notes',
      'wall_notes',
      'wall_notes',
      'wall_notes',
    ]);

    const controllerFile = path.join(
      SRC_ROOT,
      'presentation',
      'controllers',
      'wall-note.controller.ts',
    );
    const controllerSource = fs.readFileSync(controllerFile, 'utf8');
    expect(checkFileViolations(controllerFile, controllerSource)).toEqual([]);
    expect(extractSqlReferencedTables(controllerSource)).toEqual([]);

    const userServiceFile = path.join(SRC_ROOT, 'user', 'user.service.ts');
    expect(
      checkFileViolations(
        userServiceFile,
        `import type { WallNoteService } from '../wall-note/index.js';`,
      ),
    ).toEqual([]);
    expect(
      checkFileViolations(
        path.join(SRC_ROOT, 'task', 'task.service.ts'),
        `import type { WallNoteService } from '../wall-note/index.js';`,
      ),
    ).toHaveLength(1);

    const indexContent = fs.readFileSync(path.join(SRC_ROOT, 'index.ts'), 'utf8');
    expect(indexContent).toContain('createWallNoteService(pool, clock)');
    expect(indexContent).toContain('wallNoteService,');
  });

  it('enforces S6 StudyService boundaries: calls only EconomyService/ReminderService via public index, never touches wallets or economy_transactions, no external call inside txManager.run, and wired with PgEconomyService (S6, FR-006, BR-015, ADR-001, ADR-002, ADR-003)', () => {
    const studyServiceFile = path.join(SRC_ROOT, 'study', 'study.service.ts');
    const studyRepoFile = path.join(SRC_ROOT, 'study', 'study.repository.ts');

    // Allowed: importing EconomyService and ReminderService strictly via public index.js
    expect(
      checkFileViolations(
        studyServiceFile,
        [
          `import type { EconomyService } from '../economy/index.js';`,
          `import type { ReminderService } from '../reminder/index.js';`,
        ].join('\n'),
      ),
    ).toEqual([]);

    // Forbidden: StudyService calling user, task, reward, or challenge
    for (const forbidden of ['user', 'task', 'reward', 'challenge']) {
      expect(
        checkFileViolations(
          studyServiceFile,
          `import { something } from '../${forbidden}/index.js';`,
        ),
      ).toHaveLength(1);
    }

    // Forbidden: StudyService importing economy or reminder internals
    for (const badInternal of [
      `import { PgEconomyService } from '../economy/economy.service.js';`,
      `import { creditWallet } from '../economy/economy.repository.js';`,
      `import { InMemoryEconomyService } from '../economy/economy.stub.js';`,
      `import { ReminderRepository } from '../reminder/reminder.repository.js';`,
    ]) {
      expect(checkFileViolations(studyServiceFile, badInternal)).toHaveLength(1);
    }

    // Forbidden: StudyRepository writing to wallets or economy_transactions
    expect(
      checkFileViolations(
        studyRepoFile,
        `const sql = 'UPDATE wallets SET coins_balance = coins_balance + 10 WHERE user_id = $1';`,
      ),
    ).toHaveLength(1);
    expect(
      checkFileViolations(
        studyRepoFile,
        `const sql = 'INSERT INTO economy_transactions (user_id, kind) VALUES ($1, $2)';`,
      ),
    ).toHaveLength(1);

    // Forbidden: any other service or presentation writing to study tables
    for (const studyTable of ['study_sessions', 'study_segments', 'study_payments']) {
      for (const other of ['user', 'economy', 'task', 'reward', 'challenge', 'reminder']) {
        const badFile = path.join(SRC_ROOT, other, `${other}.repository.ts`);
        expect(
          checkFileViolations(badFile, `const sql = 'DELETE FROM ${studyTable} WHERE user_id = $1';`),
        ).toHaveLength(1);
      }
      const badController = path.join(
        SRC_ROOT,
        'presentation',
        'controllers',
        'study.controller.ts',
      );
      expect(
        checkFileViolations(
          badController,
          `const sql = 'INSERT INTO ${studyTable} (user_id) VALUES ($1)';`,
        ),
      ).toHaveLength(1);
    }

    // Actual src/study/* files import only allowed service modules (economy, reminder) and never reference wallets or economy_transactions in SQL
    const studyFiles = collectTsFiles(path.join(SRC_ROOT, 'study'));
    expect(studyFiles.length).toBeGreaterThan(0);
    const importedServices = new Set<ServiceModule>();
    for (const file of studyFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = resolveRelativeTarget(file, spec);
        if (!target) continue;
        const targetArea = topLevelAreaOf(target);
        if (isServiceModule(targetArea) && targetArea !== 'study') {
          importedServices.add(targetArea);
        }
      }
      const referencedTables = extractSqlReferencedTables(content);
      expect(referencedTables).not.toContain('wallets');
      expect(referencedTables).not.toContain('economy_transactions');
    }
    expect(Array.from(importedServices).sort()).toEqual(['economy', 'reminder']);

    // Static check: no external HTTP/provider call inside any txManager.run(...) callback in src/study/study.service.ts (ADR-001)
    const studyServiceSource = stripComments(fs.readFileSync(studyServiceFile, 'utf8'));
    let searchFrom = 0;
    let txBlockCount = 0;
    while (true) {
      const idx = studyServiceSource.indexOf('this.txManager.run(', searchFrom);
      if (idx === -1) break;
      let depth = 0;
      let endIdx = -1;
      for (let i = idx + 'this.txManager.run'.length; i < studyServiceSource.length; i += 1) {
        const ch = studyServiceSource[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            endIdx = i;
            break;
          }
        }
      }
      expect(endIdx).toBeGreaterThan(idx);
      const txBlock = studyServiceSource.slice(idx, endIdx + 1);
      expect(txBlock).not.toMatch(/\b(?:fetch|axios|authGateway|emailService)\b|https?:\/\//i);
      txBlockCount += 1;
      searchFrom = endIdx + 1;
    }
    expect(txBlockCount).toBeGreaterThan(0);

    // Study controller obeys presentation rules and contains no SQL
    const studyControllerFile = path.join(
      SRC_ROOT,
      'presentation',
      'controllers',
      'study.controller.ts',
    );
    const studyControllerContent = fs.readFileSync(studyControllerFile, 'utf8');
    expect(checkFileViolations(studyControllerFile, studyControllerContent)).toEqual([]);
    expect(extractSqlReferencedTables(studyControllerContent)).toEqual([]);

    // Composition root wires real economyService into createStudyService
    const indexContent = fs.readFileSync(path.join(SRC_ROOT, 'index.ts'), 'utf8');
    expect(indexContent).toContain('createStudyService({ pool, clock, economyService, reminderService })');
  });
});
