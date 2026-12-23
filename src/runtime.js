'use strict';
const { openDb, loadTrainers, TrainerDirectoryError } = require('./db');
const { handleUpdate, settleUpdate, deliverCard, cardLookupInput, isGroupedKpiCardAction, passiveCardUpdate, PassiveCardDeliveryFailure, acknowledgeDirectoryHeldUpdate } = require('./bot');
const { authorized } = require('./archive');
const { sendSummary, parsePendingRequest, sendOpenTasks } = require('./summary');
const { sendReminders, remindDuringDirectoryFailure } = require('./reminders');
const { exportPending, parseExcelDownloadRequest, sendExcelDownloadNotice } = require('./exports');
const { sheetTargets, syncTrainerSheets } = require('./trainer-sheets');
const { parseSyncRequest, sendSyncReport, parseKpiHoldsRequest, sendKpiHoldsReport } = require('./sync-report');
const { isHelpRequest, sendHelp } = require('./help');
const { parsePlanPreviewRequest, sendPlanPreviewReply } = require('./plan-preview-command');
const { parsePlanTimingRequest, sendPlanTimingReport, parsePlanDatesRequest, sendPlanDatesReport, parseKpiUnplacedRequest, sendKpiUnplacedReport, parseKpiMissingRequest, sendKpiMissingReport, parsePlanMissingRequest, sendPlanMissingReport, parsePlanConflictsRequest, sendPlanConflictsReport } = require('./plan-missing-report');
const { parsePlanWeekCommand } = require('./plan-week-input');
const { sendPlanWeekReply } = require('./plan-week-command');
const { parseKpiHoldCommand } = require('./kpi-hold-input');
const { sendKpiHoldReply } = require('./kpi-hold-command');
const { telegramDelivery } = require('./telegram-delivery');
const { recordScheduledCheck, recordScheduledResult } = require('./schedule-status');

// Both n8n triggers share one regular-mode process. Keep external writes in
// execution order, including when an earlier Telegram or OneDrive call fails.
let queue = Promise.resolve();
function run(options) {
  const next = queue.then(() => execute(options));
  queue = next.catch(() => {});
  return next;
}

async function execute({
  filename, trainers, config, update, api, clock = Date.now, now: observedNow, scheduledAt,
}) {
  if (update !== undefined && !authorized(update, config)) return;
  const began = clock();
  const now = observedNow ?? new Date(began);
  const deliveryClock = observedNow == null ? clock : () => now.getTime() + (clock() - began);
  const db = openDb(filename);
  const scheduled = update === undefined;
  let started = null;
  const failedServices = new Set();
  try {
    if (scheduled) started = recordScheduledCheck(db, scheduledAt ?? now, clock());
    const message = update?.message;
    const telegram = telegramDelivery(db, api, clock);
    const reply = text => telegram.send(text, message.message_id);
    if (await acknowledgeDirectoryHeldUpdate(db, update, config, telegram)) { telegram.finish(); return; }
    if (isHelpRequest(message)) {
      await sendHelp(db, message, reply);
      return;
    }
    if (parseExcelDownloadRequest(message)) {
      await sendExcelDownloadNotice(db, message, reply, 'n8n');
      return;
    }
    const syncRequest = parseSyncRequest(message);
    if (syncRequest) {
      await sendSyncReport(db, trainers, message, syncRequest, reply, clock, { oneDriveExpected: api.upload?.expectedDestination });
      return;
    }
    const holdsReport = parseKpiHoldsRequest(message);
    if (holdsReport) {
      await sendKpiHoldsReport(db, trainers, message, holdsReport, reply);
      return;
    }
    const planTiming = parsePlanTimingRequest(message);
    if (planTiming) {
      await sendPlanTimingReport(db, trainers, message, planTiming, reply);
      return;
    }
    const planDates = parsePlanDatesRequest(message);
    if (planDates) {
      await sendPlanDatesReport(db, trainers, message, planDates, reply);
      return;
    }
    const unplacedKpi = parseKpiUnplacedRequest(message);
    if (unplacedKpi) {
      await sendKpiUnplacedReport(db, trainers, message, unplacedKpi, reply);
      return;
    }
    const missingKpi = parseKpiMissingRequest(message);
    if (missingKpi) {
      await sendKpiMissingReport(db, trainers, message, missingKpi, reply);
      return;
    }
    const missingPlan = parsePlanMissingRequest(message);
    if (missingPlan) {
      await sendPlanMissingReport(db, trainers, message, missingPlan, reply);
      return;
    }
    const conflicts = parsePlanConflictsRequest(message);
    if (conflicts) {
      await sendPlanConflictsReport(db, trainers, message, conflicts, reply);
      return;
    }
    const planPreview = parsePlanPreviewRequest(message);
    if (planPreview) {
      await sendPlanPreviewReply(db, trainers, message, planPreview, reply, 'n8n', clock);
      return;
    }
    const planWeekRequest = parsePlanWeekCommand(message);
    if (planWeekRequest) {
      await sendPlanWeekReply(db, trainers, message, planWeekRequest, reply);
      return;
    }
    const kpiHoldRequest = parseKpiHoldCommand(message);
    if (kpiHoldRequest) {
      await sendKpiHoldReply(db, trainers, message, kpiHoldRequest, reply);
      return;
    }
    const pendingRequest = parsePendingRequest(message);
    if (pendingRequest) {
      await sendOpenTasks(db, now, message, pendingRequest, reply, deliveryClock);
      return;
    }
    if (cardLookupInput(message) || isGroupedKpiCardAction(update)) {
      // Opening one card should not run retries for unrelated cards or exports.
      await handleUpdate(db, update, config, telegram, now);
      return;
    }
    try { loadTrainers(db, trainers); } catch (error) {
      // Don't classify messages or write provider files against an invalid
      // directory. Keep the failure visible even if stored reminders work.
      if (!(error instanceof TrainerDirectoryError)) throw error;
      if (scheduled) return await remindDuringDirectoryFailure(db, now, telegram, error);
      if (await acknowledgeDirectoryHeldUpdate(db, update, config, telegram, { record: true })) { telegram.finish(); return; }
      throw error;
    }
    const errors = [];
    async function attempt(service, action) {
      try { return await action(); } catch (error) {
        errors.push(error);
        failedServices.add(service);
      }
    }
    if (update !== undefined) {
      const result = await attempt('telegram', () => settleUpdate(db, update, config, telegram, now));
      // A notice about a stale card action is not a request to retry queued cards.
      if (result === passiveCardUpdate || result instanceof PassiveCardDeliveryFailure) {
        telegram.finish();
        if (result instanceof PassiveCardDeliveryFailure) throw result.error;
        return;
      }
    } else if (telegram.ready()) {
      await attempt('telegram', () => sendSummary(db, now, telegram.send, deliveryClock));
      if (telegram.ready()) await attempt('telegram', () => sendReminders(db, now, telegram.send));
    }
    if ((update === undefined || !errors.length) && telegram.ready()) {
      for (const message of db.prepare('SELECT id FROM messages WHERE pending_view IS NOT NULL ORDER BY id').all()) {
        await attempt('telegram', () => deliverCard(db, telegram, message.id));
        if (!telegram.ready()) break;
      }
    }
    telegram.finish();
    await attempt('onedrive', () => exportPending(db, api.upload, clock));
    // Sheets reflects current deadlines, even when n8n replays an old tick.
    await attempt('sheets', () => syncTrainerSheets(db, sheetTargets(trainers), api.sheets, new Date(clock()), clock,
      { recheckProtectedCells: scheduled }));
    if (errors.length) throw errors[0];
    if (started != null) recordScheduledResult(db, started, true, clock());
  } catch (error) {
    if (started != null) {
      // A failed status write must not swallow the initial error.
      try { recordScheduledResult(db, started, false, clock(), failedServices); } catch { /* Preserve the initial failure. */ }
    }
    throw error;
  } finally {
    db.close();
  }
}

module.exports = { run };
