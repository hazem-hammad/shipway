/**
 * Sends word about a project that is not about one of its deploys: to the people on its notification
 * list, and to its webhook (or the instance's). Never throws; what happened goes in the audit log.
 */
import { eq } from 'drizzle-orm';
import type { ShipwayDb } from '../db/index.js';
import { projects } from '../db/schema.js';
import { getSetting } from '../db/settings.js';
import type { SecretBox } from '../lib/secretbox.js';
import { recordAudit } from './audit.js';
import { mainBaseDomain } from './addresses.js';
import type { TransportFactory } from './mailer.js';
import { sendWebhookText } from './notify.js';
import { describeOutcome, emitProjectEvent, type NotifyEvent } from './notifybus.js';

export interface AlertDeps {
  db: ShipwayDb;
  secretBox: SecretBox;
  fetchImpl: typeof fetch;
  /** Test-only: how mail is sent. */
  mailTransportFactory?: TransportFactory;
}

export interface ProjectAlert {
  event: Exclude<NotifyEvent, `deploy_${string}`>;
  /** What happened, in one line without the project's name: `The app is down`. */
  title: string;
  /** What more there is to say. */
  detail: string;
  good?: boolean;
  /** The page of the project to open, such as `logs`. */
  page?: string;
  audit: { action: string; meta: Record<string, unknown> };
}

export async function sendProjectAlert(deps: AlertDeps, projectId: number, alert: ProjectAlert): Promise<void> {
  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) return;

  const base = mainBaseDomain(deps.db);
  const link = base === null ? null : `https://ship.${base}/projects/${String(projectId)}${alert.page ? `/${alert.page}` : ''}`;
  const text = [
    `${alert.good ? '[OK]' : alert.event === 'backup_failed' ? '[FAILED]' : '[DOWN]'} ${alert.title}`,
    '',
    `Project: ${project.name} (${project.slug})`,
    '',
    alert.detail,
    ...(link ? ['', `Open it in Shipway: ${link}`] : []),
    '',
    "Sent by Shipway because your address is on this project's notification list (Project > Settings > Notifications).",
  ].join('\n');

  const mail = await emitProjectEvent(
    deps.db,
    projectId,
    alert.event,
    { subject: `[${project.slug}] ${alert.title}`, text },
    deps.secretBox,
    deps.mailTransportFactory,
  );

  let webhook = 'none set';
  const url = project.notifyWebhookUrl ?? getSetting<string>(deps.db, 'notify_webhook_url');
  if (url) {
    try {
      await sendWebhookText(deps.fetchImpl, url, `${alert.good ? '✅' : '❌'} [${project.slug}] ${alert.title}. ${alert.detail}`, {
        context: { title: `[${project.slug}] ${alert.title}`, severity: alert.good ? 'success' : 'failure' },
      });
      webhook = 'sent';
    } catch {
      // The address is a secret and may be in the error, so the error is not kept.
      webhook = 'failed';
    }
  }

  recordAudit(deps.db, {
    actorId: null,
    actorName: 'system',
    action: alert.audit.action,
    targetType: 'project',
    targetName: project.slug,
    meta: { ...alert.audit.meta, email: describeOutcome(mail).replace(/^notification: /, ''), webhook },
  });
}
