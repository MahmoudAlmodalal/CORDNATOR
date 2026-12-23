import { DurableObject } from 'cloudflare:workers';
import { cloudflareTrainerDirectory } from '../src/cloudflare-trainers.js';
import { initSchema, loadTrainers, TrainerDirectoryError } from '../src/db.js';
import { handleUpdate, settleUpdate, deliverCard, cardLookupInput, isGroupedKpiCardAction, passiveCardUpdate, PassiveCardDeliveryFailure, acknowledgeDirectoryHeldUpdate } from '../src/bot.js';
import { authorized, usableMessageId, forwardedCopyReply } from '../src/archive.js';
import { sendSummary, parsePendingRequest, sendOpenTasks } from '../src/summary.js';
import { sendReminders, remindDuringDirectoryFailure } from '../src/reminders.js';
import { exportPending, trackingWorkbook, parseExcelDownloadRequest, sendExcelDownloadNotice } from '../src/exports.js';
import { folderMetadataUrl, readFolderMetadata, workbookUploadUrl, expectedDestination } from '../src/onedrive-destination.js';
import { archiveSnapshot } from '../src/archive-export.js';
import { readTelegramExcelReceipt } from '../src/export-receipts.js';
import { isHelpRequest, sendHelp } from '../src/help.js';
import { parsePlanWeekCommand } from '../src/plan-week-input.js';
import { parseKpiHoldCommand } from '../src/kpi-hold-input.js';
import { sendCommandReply } from '../src/command-reply.js';
import { parsePlanPreviewRequest, sendPlanPreviewReply } from '../src/plan-preview-command.js';
import { parsePlanTimingRequest, sendPlanTimingReport, parsePlanDatesRequest, sendPlanDatesReport, parseKpiUnplacedRequest, sendKpiUnplacedReport, parseKpiMissingRequest, sendKpiMissingReport, parsePlanMissingRequest, sendPlanMissingReport, parsePlanConflictsRequest, sendPlanConflictsReport } from '../src/plan-missing-report.js';
import { parseSyncRequest, sendSyncReport, parseKpiHoldsRequest, sendKpiHoldsReport } from '../src/sync-report.js';
import { telegramDelivery, telegramRetryAt } from '../src/telegram-delivery.js';
import { recordScheduledCheck, recordScheduledResult } from '../src/schedule-status.js';
import { ProviderRequestError, MicrosoftTokenRefreshError, MissingUploadConfirmationError, TelegramSendUnconfirmedError, telegramErrorStatus, telegramMessageErrorStatus, requireUploadConfirmation } from '../src/provider-errors.js';
import { oneDriveConfigStatus } from '../src/onedrive-config.js';
import { cloudflareTelegramConfig, webhookSecret } from '../src/cloudflare-telegram-config.js';

const deletedCard = Symbol('deleted Telegram card');
const protectedRoutes = new Set(['/webhook', '/tick', '/reset-db', '/setup-webhook']);

class TelegramDocumentTimeoutError extends Error {
  constructor() { super('Telegram sendDocument: timed out'); }
}

class TelegramDocumentUnconfirmedError extends Error {
  constructor(detail) { super(`Telegram sendDocument: ${detail}; delivery unconfirmed`); }
}

const documentTimedOut = (signal, error) => error?.name === 'TimeoutError'
  || (signal.aborted && signal.reason?.name === 'TimeoutError');

function createDoDb(storage) {
  const sql = storage.sql;
  return {
    exec(query) {
      const cleaned = query
        .replace(/PRAGMA\s+journal_mode\s*=\s*WAL\s*;?/gi, '')
        .replace(/PRAGMA\s+busy_timeout\s*=\s*\d+\s*;?/gi, '');
      if (cleaned.trim()) sql.exec(cleaned);
    },
    prepare(query) {
      return {
        get(...params) {
          return sql.exec(query, ...params).toArray()[0];
        },
        all(...params) {
          return sql.exec(query, ...params).toArray();
        },
        iterate(...params) {
          // Callers consume the cursor synchronously, before yielding control.
          return sql.exec(query, ...params);
        },
        run(...params) {
          const cursor = sql.exec(query, ...params);
          return { changes: cursor.rowsWritten ?? 0 };
        },
      };
    },
    transaction(work) {
      return storage.transactionSync(work);
    },
  };
}

function telegramApi(token, chatId) {
  const baseUrl = `https://api.telegram.org/bot${token}`;
  const sentToChat = message => Number.isSafeInteger(message?.chat?.id) && String(message.chat.id) === String(chatId);

  async function post(method, body, ignorable) {
    const unconfirmed = detail => method === 'sendMessage'
      ? new TelegramSendUnconfirmedError(detail) : new Error(`Telegram ${method}: ${detail}`);
    let res;
    try {
      res = await fetch(`${baseUrl}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw unconfirmed('connection failed');
    }
    if (res.status >= 300 && res.status < 400) throw unconfirmed('redirect response without confirmation');
    if (res.ok && res.status !== 200) throw unconfirmed('incomplete response without confirmation');
    const data = await res.json().catch(() => null);
    const status = method === 'sendMessage' ? telegramMessageErrorStatus(res.status, data)
      : telegramErrorStatus(res.status, data?.error_code);
    if (status == null && res.status === 200 && data?.ok === true) {
      const message = data.result;
      const sameChat = sentToChat(message);
      if (method === 'sendMessage') {
        if (!usableMessageId(message?.message_id)) throw unconfirmed('missing or invalid message ID');
        if (!sameChat) throw unconfirmed('missing or mismatched chat confirmation');
      }
      if (method === 'editMessageText' && (!sameChat || message?.message_id !== body.message_id)) {
        throw new Error('Telegram editMessageText: missing or mismatched card confirmation');
      }
      return message;
    }
    if (method === 'sendMessage' && status == null && data?.ok !== false) throw unconfirmed('invalid response');
    const description = data?.ok === true ? '' : String(data?.description || '');
    if (status === 400 && method === 'editMessageText' && /message to edit not found/i.test(description)) {
      return deletedCard;
    }
    if (status === 400 && ignorable?.test(description)) return;
    throw new ProviderRequestError(`Telegram ${method}`, status, data?.parameters?.retry_after, res.headers?.get('Retry-After'));
  }

  return {
    async card(id, card, beforeReplacement = () => {}, source) {
      if (id != null) {
        const edited = await post('editMessageText', { chat_id: chatId, message_id: id, ...card }, /message is not modified/i);
        if (edited !== deletedCard) return id;
        beforeReplacement();
      }
      const sent = await post('sendMessage', { chat_id: chatId, ...card, ...forwardedCopyReply(chatId, source) });
      return sent.message_id;
    },
    async answer(queryId, text) {
      await post('answerCallbackQuery', { callback_query_id: queryId, ...(text ? { text } : {}) }, /query is too old|query ID is invalid/i);
    },
    async send(text, replyTo = null) {
      const reply = usableMessageId(replyTo)
        ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }
        : {};
      await post('sendMessage', { chat_id: chatId, text, ...reply });
    },
    async sendDocument(filename, buffer) {
      const form = new FormData();
      form.append('chat_id', chatId);
      form.append('document', new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }), filename);
      const signal = AbortSignal.timeout(30000);
      let res;
      try {
        res = await fetch(`${baseUrl}/sendDocument`, {
          method: 'POST',
          body: form,
          redirect: 'manual',
          signal,
        });
      } catch (error) {
        if (documentTimedOut(signal, error)) throw new TelegramDocumentTimeoutError();
        throw new TelegramDocumentUnconfirmedError('connection failed');
      }
      if (res.status >= 300 && res.status < 400) throw new TelegramDocumentUnconfirmedError('redirect response without confirmation');
      if (res.ok && res.status !== 200) throw new TelegramDocumentUnconfirmedError('invalid response');
      const data = await res.json().catch(error => {
        // Keep explicit HTTP rejections actionable, even if the body times out.
        if (res.ok && documentTimedOut(signal, error)) throw new TelegramDocumentTimeoutError();
        return null;
      });
      const status = telegramErrorStatus(res.status, data?.error_code);
      const explicitRejection = data?.ok === false && Number.isInteger(data.error_code)
        && data.error_code >= 400 && data.error_code <= 599;
      if (res.status === 502 && status === 502 && !explicitRejection) {
        throw new TelegramDocumentUnconfirmedError('gateway response without confirmation');
      }
      if (res.status === 200 && status == null && data?.ok !== true) {
        throw new TelegramDocumentUnconfirmedError('invalid response');
      }
      if (status != null || res.status !== 200 || data?.ok !== true) {
        throw new ProviderRequestError('Telegram sendDocument', status, data?.parameters?.retry_after, res.headers?.get('Retry-After'));
      }
      if (!usableMessageId(data.result?.message_id)) throw new TelegramDocumentUnconfirmedError('missing or invalid message ID');
      if (!sentToChat(data.result)) throw new TelegramDocumentUnconfirmedError('missing or mismatched chat confirmation');
      const document = data.result.document;
      // A successful message can only checkpoint the workbook if it carries
      // a file. The Bot API may omit the original name and byte count.
      if (typeof document?.file_id !== 'string' || !document.file_id.trim()
          || (document.file_name !== undefined && (typeof document.file_name !== 'string'
            || document.file_name.normalize('NFC') !== filename.normalize('NFC')))
          || (document.file_size !== undefined && document.file_size !== buffer.byteLength)) {
        throw new TelegramDocumentUnconfirmedError('missing or mismatched document confirmation');
      }
    },
  };
}

async function getMicrosoftAccessToken(env) {
  const body = new URLSearchParams({
    client_id: env.MS_CLIENT_ID,
    client_secret: env.MS_CLIENT_SECRET,
    refresh_token: env.MS_REFRESH_TOKEN,
    grant_type: 'refresh_token',
    scope: 'Files.ReadWrite offline_access',
  });
  let res;
  try {
    res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      // Only the configured sign-in endpoint can receive this request.
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    // The file request cannot have started. Keep the credential endpoint's
    // transport error private, and leave Graph file-write failures separate.
    throw new MicrosoftTokenRefreshError(null, null);
  }
  if (res.status !== 200) {
    // Retain only the status and throttle hint, not the provider's body.
    // Accepted or partial responses do not establish usable credentials.
    throw new MicrosoftTokenRefreshError(res.status, res.headers.get('Retry-After'));
  }
  const data = await res.json().catch(() => null);
  const token = data?.access_token;
  // Treat the token as opaque; check only its suitability for a Bearer
  // Authorization header, never decode or inspect its claims.
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*(?![\s\S])/u.test(token) ||
      data?.error != null ||
      (data?.token_type != null && (typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer'))) {
    throw new MicrosoftTokenRefreshError(null, null);
  }
  return token;
}

function createUploader(env, configured) {
  if (configured) {
    let cachedToken = null;
    const request = async (action, url, options) => {
      if (!cachedToken) cachedToken = await getMicrosoftAccessToken(env);
      let res;
      try {
        res = await fetch(url, {
          ...options,
          headers: { ...options.headers, Authorization: `Bearer ${cachedToken}` },
          // Workerd supports manual mode with the deployed compatibility flags.
          // Keep authenticated Graph requests from following redirects.
          redirect: 'manual',
          signal: AbortSignal.timeout(30000),
        });
      } catch {
        // A disconnected PUT may already have reached OneDrive. A failed
        // lookup never starts a file upload. Do not pass through request details.
        if (options.method === 'PUT') throw new MissingUploadConfirmationError();
        throw new ProviderRequestError(action, null);
      }
      if (res.status >= 300 && res.status < 400 && options.method === 'PUT') throw new MissingUploadConfirmationError();
      if (!res.ok) throw new ProviderRequestError(action, res.status, res.headers.get('Retry-After'));
      // A direct workbook PUT must return a completed driveItem receipt.
      // In particular, HTTP 202 only accepts the request for processing.
      if (options.method === 'PUT' && res.status !== 200 && res.status !== 201) throw new MissingUploadConfirmationError();
      if (options.method === 'GET' && res.status !== 200) return null;
      return res.json().catch(() => null);
    };
    return Object.assign(async (filename, buffer, destination) => {
      const receipt = await request('OneDrive upload', workbookUploadUrl(destination, filename), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
        body: buffer,
      });
      requireUploadConfirmation(receipt, filename, buffer.byteLength, destination);
    }, {
      expectedDestination: expectedDestination(env),
      async resolveDestination() {
        return readFolderMetadata(await request('OneDrive folder lookup', folderMetadataUrl, { method: 'GET' }));
      },
    });
  }
  return null;
}

function parseTrainers(env) {
  return cloudflareTrainerDirectory(env).trainers;
}

function telegramConfigured(env, secret) {
  if (secret === null) return false;
  try {
    cloudflareTelegramConfig(env);
    return true;
  } catch {
    // This public check reports only whether local settings are usable.
    return false;
  }
}

export class TrainerTrackerDO extends DurableObject {
  #pendingWork = Promise.resolve();

  constructor(ctx, env) {
    super(ctx, env);
    this.db = createDoDb(ctx.storage);
    this.initialized = false;
  }

  #enqueue(action) {
    // Provider calls can yield while a snapshot is in flight. Keep another
    // request from processing that same snapshot until its outcome is saved.
    const next = this.#pendingWork.then(action);
    this.#pendingWork = next.catch(() => {});
    return next;
  }

  ensureSchema() {
    if (!this.initialized) {
      initSchema(this.db);
      this.initialized = true;
    }
  }

  ensureReady(trainers) {
    this.ensureSchema();
    try { loadTrainers(this.db, trainers); } catch (error) {
      if (!(error instanceof TrainerDirectoryError)) throw error;
      throw new TrainerDirectoryError('TRAINERS_JSON contains an invalid trainer directory');
    }
  }

  async sendExcelToTelegram(tgApi, message, clock) {
    const key = `telegram_export:${message.chat.id}:${message.message_id}`;
    const receipt = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    const previous = receipt?.value;
    const attempt = readTelegramExcelReceipt(previous);
    if (attempt?.state === 'complete') return { ok: true, exported: true };
    // A damaged receipt may represent a completed send. Keep it for
    // diagnosis, and don't replay the download just because it is unreadable.
    if (attempt?.state === 'unconfirmed' || (receipt && !attempt)) {
      return { ok: true, exported: false, unconfirmed: true };
    }
    const previousArchive = attempt?.archive;
    const save = this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    // Wait before generating workbooks as well as before sending them. Keep
    // an existing archive checkpoint intact for a replay of this request.
    const retryAt = telegramRetryAt(this.db, clock());
    if (retryAt !== null) {
      if (previous == null) save.run(key, 'archive-deferred');
      return { retryAt };
    }
    const snapshot = archiveSnapshot(this.db);
    const checkpoint = `archive:${snapshot.hash}`;
    const clear = this.db.prepare('DELETE FROM settings WHERE key=?');
    const [archive, tracking] = await Promise.all([
      previousArchive?.hash === snapshot.hash ? null : snapshot.workbook(),
      trackingWorkbook(this.db),
    ]);
    const send = async (name, bytes, file) => {
      // A restart can lose the response even if Telegram accepted the file.
      // Until the attempt returns, a replay must not send that file again.
      save.run(key, `${file}-unconfirmed`);
      try { await tgApi.sendDocument(name, bytes); } catch (error) {
        const fallback = file === 'tracking' ? checkpoint : previous;
        // A timed-out upload may already have reached this chat. Preserve
        // the distinction from a definite rejection without claiming delivery.
        if (error instanceof TelegramDocumentTimeoutError || (error instanceof ProviderRequestError && error.status === 408)) {
          save.run(key, `${file}-timeout`);
        } else if (!(error instanceof TelegramDocumentUnconfirmedError)) {
          let outcome = fallback;
          if (error instanceof ProviderRequestError && error.status === 429 && file === 'archive' &&
              (previous == null || previous === 'archive-deferred')) {
            outcome = 'archive-deferred';
          } else if (error instanceof ProviderRequestError && error.status >= 400 && error.status < 500 && error.status !== 429) {
            // Keep the existing archive receipt if a refreshed archive was rejected.
            if (file === 'tracking') outcome = `${checkpoint}:tracking-rejected`;
            else if (previous == null || previous === 'archive-rejected' || previous === 'archive-deferred') outcome = 'archive-rejected';
          }
          // Preserve the existing retry policy for attempts with a known result.
          if (outcome == null) clear.run(key);
          else save.run(key, outcome);
        }
        throw error;
      }
    };
    // A Telegram download leaves OneDrive's upload checkpoint untouched.
    if (archive) await send('أرشيف الرسائل.xlsx', archive, 'archive');
    await send('متابعة التكليفات.xlsx', tracking, 'tracking');
    save.run(key, '1');
    return { ok: true, exported: true };
  }

  resetDatabase() {
    this.ensureReady(parseTrainers(this.env));
    this.db.transaction(() => {
      this.db.exec('DELETE FROM messages; DELETE FROM tasks; DELETE FROM settings; DELETE FROM trainers;');
    });
    loadTrainers(this.db, parseTrainers(this.env));
  }

  async process({ update, scheduledTime }) {
    const config = cloudflareTelegramConfig(this.env);
    if (update !== undefined && !authorized(update, config)) {
      return { ok: true, ignored: true };
    }
    this.ensureSchema();
    const clock = Date.now;
    const telegram = telegramDelivery(this.db, telegramApi(config.token, config.chatId), clock);
    const message = update?.message;
    const excelDownload = parseExcelDownloadRequest(message, true);
    const oneDrive = oneDriveConfigStatus(this.env);
    const uploader = createUploader(this.env, oneDrive.configured);
    const now = new Date(clock());
    const trigger = typeof scheduledTime === 'number' ? new Date(scheduledTime) : now;
    const scheduled = update === undefined;
    const started = scheduled
      ? recordScheduledCheck(this.db, Number.isFinite(trigger.getTime()) ? trigger : now, now.getTime())
      : null;
    const failedServices = new Set();
    const reply = response => telegram.send(response, message.message_id);
    try {
      if (await acknowledgeDirectoryHeldUpdate(this.db, update, config, telegram)) {
        telegram.finish();
        return { ok: true };
      }
      const sync = parseSyncRequest(message);
      // View commands use saved records. An invalid directory must not
      // prevent the coordinator from finding or opening held work.
      if (sync) {
        let trainers;
        try { trainers = parseTrainers(this.env); } catch (error) {
          if (!(error instanceof TrainerDirectoryError)) throw error;
          trainers = null;
        }
        await sendSyncReport(this.db, trainers, message, sync, reply, clock, {
          runtime: 'Cloudflare', oneDriveConfigured: oneDrive.configured,
          oneDriveMissing: oneDrive.incomplete ? oneDrive.missing : [],
          oneDriveExpected: expectedDestination(this.env),
        });
        return { ok: true };
      }
      if (isHelpRequest(message)) {
        await sendHelp(this.db, message, reply, 'Cloudflare');
        return { ok: true };
      }
      if (excelDownload === 'usage') {
        await sendExcelDownloadNotice(this.db, message, reply, 'Cloudflare');
        return { ok: true };
      }
      const planTiming = parsePlanTimingRequest(message);
      if (planTiming) {
        await sendPlanTimingReport(this.db, null, message, planTiming, reply, 'Cloudflare');
        return { ok: true };
      }
      const planDates = parsePlanDatesRequest(message);
      if (planDates) {
        await sendPlanDatesReport(this.db, null, message, planDates, reply, 'Cloudflare');
        return { ok: true };
      }
      const unplacedKpi = parseKpiUnplacedRequest(message);
      if (unplacedKpi) {
        await sendKpiUnplacedReport(this.db, null, message, unplacedKpi, reply, 'Cloudflare');
        return { ok: true };
      }
      const missingKpi = parseKpiMissingRequest(message);
      if (missingKpi) {
        await sendKpiMissingReport(this.db, null, message, missingKpi, reply, 'Cloudflare');
        return { ok: true };
      }
      const missingPlan = parsePlanMissingRequest(message);
      if (missingPlan) {
        await sendPlanMissingReport(this.db, null, message, missingPlan, reply, 'Cloudflare');
        return { ok: true };
      }
      const conflicts = parsePlanConflictsRequest(message);
      if (conflicts) {
        await sendPlanConflictsReport(this.db, null, message, conflicts, reply, 'Cloudflare');
        return { ok: true };
      }
      const planPreview = parsePlanPreviewRequest(message);
      if (planPreview) {
        await sendPlanPreviewReply(this.db, null, message, planPreview, reply, 'Cloudflare');
        return { ok: true };
      }
      if (parsePlanWeekCommand(message)) {
        const key = `cloud_plan_week:${message.chat.id}:${message.message_id}`;
        await sendCommandReply(this.db, key, reply,
          () => 'اختيار أسبوع الخطة متاح في n8n فقط. نسخة Cloudflare لا تزامن Google Sheets؛ لم يُحفظ أي اختيار.');
        return { ok: true };
      }
      const holdsReport = parseKpiHoldsRequest(message);
      if (holdsReport) {
        await sendKpiHoldsReport(this.db, null, message, holdsReport, reply, 'Cloudflare');
        return { ok: true };
      }
      if (parseKpiHoldCommand(message)) {
        const key = `cloud_kpi_hold:${message.chat.id}:${message.message_id}`;
        await sendCommandReply(this.db, key, reply,
          () => 'استثناء تقييم من Google Sheets متاح في n8n فقط. لم يتغيّر أي سجل.');
        return { ok: true };
      }
      const pending = parsePendingRequest(message);
      if (pending) {
        await sendOpenTasks(this.db, now, message, pending, reply, clock);
        return { ok: true };
      }
      if (cardLookupInput(message) || isGroupedKpiCardAction(update)) {
        await handleUpdate(this.db, update, config, telegram, now);
        return { ok: true };
      }

      try { this.ensureReady(parseTrainers(this.env)); } catch (error) {
        if (!(error instanceof TrainerDirectoryError)) throw error;
        if (scheduled) return await remindDuringDirectoryFailure(this.db, now, telegram, error);
        if (await acknowledgeDirectoryHeldUpdate(this.db, update, config, telegram, { record: true })) {
          telegram.finish();
          return { ok: true };
        }
        throw error;
      }
      // A direct download still requires a valid directory after the usage check.
      if (excelDownload === 'download') {
        const result = await this.sendExcelToTelegram(telegram, message, clock);
        telegram.finish();
        return result;
      }

      const errors = [];
      const attempt = async (service, action) => {
        try { return await action(); } catch (error) {
          errors.push(error);
          failedServices.add(service);
        }
      };
      if (!scheduled) {
        const result = await attempt('telegram', () => settleUpdate(this.db, update, config, telegram, now));
        if (result === passiveCardUpdate || result instanceof PassiveCardDeliveryFailure) {
          telegram.finish();
          if (result instanceof PassiveCardDeliveryFailure) throw result.error;
          return { ok: true };
        }
      } else if (telegram.ready()) {
        await attempt('telegram', () => sendSummary(this.db, now, telegram.send, clock));
        if (telegram.ready()) await attempt('telegram', () => sendReminders(this.db, now, telegram.send));
      }
      if ((scheduled || !errors.length) && telegram.ready()) {
        for (const row of this.db.prepare('SELECT id FROM messages WHERE pending_view IS NOT NULL ORDER BY id').all()) {
          await attempt('telegram', () => deliverCard(this.db, telegram, row.id));
          if (!telegram.ready()) break;
        }
      }
      telegram.finish();
      if (uploader) await attempt('onedrive', () => exportPending(this.db, uploader, clock));
      if (errors.length) throw errors[0];
      if (started != null) recordScheduledResult(this.db, started, true, clock());
      return { ok: true };
    } catch (error) {
      if (started != null) {
        try { recordScheduledResult(this.db, started, false, clock(), failedServices); } catch { /* Keep the original error. */ }
      }
      throw error;
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/update') {
      const update = await request.json();
      const result = await this.#enqueue(() => this.process({ update }));
      if (result.retryAt != null) {
        // Don't acknowledge a deferred update as a finished export. A retry
        // of the same webhook can complete the remaining workbook.
        const seconds = Math.max(1, Math.ceil((result.retryAt - Date.now()) / 1000));
        return Response.json({ ok: false, exported: false, deferred: true }, {
          status: 503, headers: { 'Retry-After': String(seconds) },
        });
      }
      return Response.json(result);
    }
    if (url.pathname === '/tick') {
      const body = await request.json().catch(() => ({}));
      const result = await this.#enqueue(() => this.process({ scheduledTime: body.scheduledTime }));
      return Response.json(result);
    }
    if (url.pathname === '/reset-db') {
      await this.#enqueue(() => this.resetDatabase());
      return Response.json({ ok: true, reset: true });
    }
    return new Response('Not found', { status: 404 });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const secret = webhookSecret(env);

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return Response.json({
        ok: true,
        service: 'trainer-tracking',
        configured: telegramConfigured(env, secret),
      });
    }

    if (request.method !== 'POST' || !protectedRoutes.has(url.pathname)) {
      return new Response('Not found', { status: 404 });
    }
    // Reject before reading the request or accessing any state.
    if (secret === null) return new Response('Service not configured', { status: 503 });
    const isAuthenticated = url.pathname === '/webhook'
      ? request.headers.get('X-Telegram-Bot-Api-Secret-Token') === secret
      : request.headers.get('Authorization') === `Bearer ${secret}`;
    if (!isAuthenticated) return new Response('Unauthorized', { status: 401 });

    if (url.pathname === '/webhook') {
      const update = await request.json();
      const stub = env.TRACKER.get(env.TRACKER.idFromName('default'));
      const res = await stub.fetch('https://tracker/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(update),
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }

    if (url.pathname === '/tick') {
      const stub = env.TRACKER.get(env.TRACKER.idFromName('default'));
      const res = await stub.fetch('https://tracker/tick', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scheduledTime: Date.now() }),
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }

    if (url.pathname === '/reset-db') {
      const stub = env.TRACKER.get(env.TRACKER.idFromName('default'));
      const res = await stub.fetch('https://tracker/reset-db', { method: 'POST' });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }

    if (url.pathname === '/setup-webhook') {
      if (!env.TELEGRAM_BOT_TOKEN) {
        return Response.json({ ok: false, error: 'Missing TELEGRAM_BOT_TOKEN' }, { status: 400 });
      }
      const webhookUrl = `${url.origin}/webhook`;
      const payload = {
        url: webhookUrl,
        allowed_updates: ['message', 'callback_query'],
        secret_token: secret,
      };
      // The registration request carries the webhook verification secret.
      // Never forward it to a redirect target or expose a provider response
      // that could echo the secret or authenticated URL.
      const unconfirmed = status => Response.json({
        ok: false, error: 'Telegram webhook setup could not be confirmed',
        ...(Number.isInteger(status) ? { providerStatus: status } : {}),
      }, { status: 502 });
      try {
        const tgRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          redirect: 'manual',
          signal: AbortSignal.timeout(15000),
        });
        if (tgRes.status !== 200) return unconfirmed(tgRes.status);
        const data = await tgRes.json().catch(() => null);
        return data?.ok === true && data.result === true
          ? Response.json({ ok: true, result: true }) : unconfirmed(tgRes.status);
      } catch {
        return unconfirmed(undefined);
      }
    }

    return new Response('Not found', { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    const stub = env.TRACKER.get(env.TRACKER.idFromName('default'));
    ctx.waitUntil(
      stub.fetch('https://tracker/tick', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scheduledTime: controller.scheduledTime }),
      })
    );
  },
};
