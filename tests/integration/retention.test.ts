import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { createHarness, type TestHarness } from '../helpers/harness';
import { ingestExecutionPage, ingestWorkflowPage } from '../../src/server/services/ingest';
import { applyRetention } from '../../src/server/services/retention';
import { recordAudit } from '../../src/server/services/audit';

let h: TestHarness;
beforeEach(() => {
  h = createHarness();
});
afterEach(() => h.cleanup());

describe('retention and archival', () => {
  it('archives then deletes executions older than the policy and preserves audit history', () => {
    ingestWorkflowPage(h.ctx, h.connection, [
      {
        id: 'wf-retention',
        name: 'Retention workflow',
        active: true,
        archived: false,
        createdAt: null,
        updatedAt: null,
        versionId: null,
        nodes: [],
        connections: {},
        tags: [],
      },
    ]);
    ingestExecutionPage(h.ctx, h.connection, [
      {
        id: 'old-execution-1',
        workflowId: 'wf-retention',
        status: 'success',
        rawStatus: 'success',
        finished: true,
        mode: 'trigger',
        startedAt: new Date(Date.now() - 400 * 86_400_000).toISOString(),
        stoppedAt: new Date(Date.now() - 400 * 86_400_000 + 1000).toISOString(),
        waitTill: null,
        retryOf: null,
        retrySuccessId: null,
        error: null,
        data: null,
      },
    ]);
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'retention.before', {});
    const auditBefore = (
      h.ctx.db.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as { c: number }
    ).c;
    const result = applyRetention(h.ctx);
    expect(result.executionsDeleted).toBe(1);
    expect(result.executionsArchived).toBe(1);
    const remaining = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM executions').get() as { c: number };
    expect(remaining.c).toBe(0);
    const auditAfter = (
      h.ctx.db.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as { c: number }
    ).c;
    expect(auditAfter).toBeGreaterThanOrEqual(auditBefore + 1);
    const auditRetention = h.ctx.db
      .prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'retention.applied'")
      .get() as { c: number };
    expect(auditRetention.c).toBe(1);
    const files = fs.readdirSync(h.ctx.config.archiveDir);
    expect(files.some((file) => file.startsWith('executions-'))).toBe(true);
    const content = fs.readFileSync(`${h.ctx.config.archiveDir}/${files[0]!}`, 'utf8');
    expect(content).toContain('old-execution-1');
  });

  it('respects a dry run', () => {
    ingestWorkflowPage(h.ctx, h.connection, [
      {
        id: 'wf-dry',
        name: 'Dry run',
        active: true,
        archived: false,
        createdAt: null,
        updatedAt: null,
        versionId: null,
        nodes: [],
        connections: {},
        tags: [],
      },
    ]);
    ingestExecutionPage(h.ctx, h.connection, [
      {
        id: 'old-dry',
        workflowId: 'wf-dry',
        status: 'success',
        rawStatus: 'success',
        finished: true,
        mode: 'trigger',
        startedAt: new Date(Date.now() - 400 * 86_400_000).toISOString(),
        stoppedAt: null,
        waitTill: null,
        retryOf: null,
        retrySuccessId: null,
        error: null,
        data: null,
      },
    ]);
    const result = applyRetention(h.ctx, { dryRun: true });
    expect(result.executionsDeleted).toBe(0);
    const count = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM executions').get() as { c: number };
    expect(count.c).toBe(1);
  });
});
