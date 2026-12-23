'use strict';

function retryDate(value) {
  // Accept the current HTTP date format, not Date.parse's loose guesses.
  if (value.length !== 29 || !value.endsWith(' GMT')) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toUTCString() === value ? timestamp : null;
}

const httpErrorStatus = value => (typeof value === 'string' || typeof value === 'number') &&
  /^[45]\d\d$/u.test(String(value)) ? Number(value) : null;

function telegramErrorStatus(httpStatus, bodyStatus) {
  const transport = httpErrorStatus(httpStatus);
  const telegram = httpErrorStatus(bodyStatus);
  // Either layer can signal a rate limit, including a wrapped API error.
  return transport === 429 || telegram === 429 ? 429 : transport ?? telegram;
}

function telegramMessageErrorStatus(httpStatus, body) {
  const status = telegramErrorStatus(httpStatus, body?.error_code);
  const reported = body?.ok === false ? httpErrorStatus(body.error_code) : null;
  // A definitive-looking wrapper must not erase a reported timeout or
  // service failure for text delivery. Preserve explicit rate limiting.
  if (status >= 400 && status < 500 && status !== 408 && status !== 429 &&
      (reported === 408 || reported >= 500)) return reported;
  return status;
}

function parseRetryAfter(retryAfter) {
  const supplied = typeof retryAfter === 'string' || typeof retryAfter === 'number' ? String(retryAfter).trim() : '';
  const delay = /^\d{1,10}$/u.test(supplied) ? Number(supplied) : NaN;
  if (delay <= 0x7fffffff) return { seconds: delay, at: null };
  const at = retryDate(supplied);
  return at == null ? null : { seconds: null, at };
}

class ProviderRequestError extends Error {
  constructor(action, responseStatus, retryAfter = null, fallbackRetryAfter = null) {
    const status = httpErrorStatus(responseStatus);
    super(`${action}: ${status ? `HTTP ${status}` : 'request failed'}`);
    this.status = status;
    const retryable = status === 429 || status === 503;
    const retry = retryable ? parseRetryAfter(retryAfter) ?? parseRetryAfter(fallbackRetryAfter) : null;
    this.retryAfterSeconds = retry?.seconds ?? null;
    this.retryAfterAt = retry?.at ?? null;
  }
}

class MicrosoftTokenRefreshError extends ProviderRequestError {
  constructor(status, retryAfter) {
    super('Microsoft OAuth token refresh failed', status, retryAfter);
  }
}

const isRateLimit = error => error instanceof ProviderRequestError && error.status === 429;
const telegramShouldDefer = error => isRateLimit(error) || (error instanceof ProviderRequestError
  && error.status === 503 && (error.retryAfterSeconds != null || error.retryAfterAt != null));

// Only throw this when no Telegram request was started.
class TelegramCredentialUnavailableError extends Error {
  constructor() { super('Telegram credential unavailable'); }
}

class TelegramSendUnconfirmedError extends Error {
  constructor(detail) { super(`Telegram sendMessage: ${detail}`); }
}

function telegramDefinitelyNotDelivered(error) {
  // No request was started, or Telegram clearly rejected it without timing out.
  return error instanceof TelegramCredentialUnavailableError ||
    (error instanceof ProviderRequestError && error.status >= 400 && error.status < 500 && error.status !== 408);
}

// A timeout or server error does not prove a text reply failed to arrive.
function telegramDeliveryUncertain(error) {
  return error instanceof TelegramSendUnconfirmedError ||
    (error instanceof ProviderRequestError && error.status != null && (error.status === 408 || error.status >= 500));
}

class MissingUploadConfirmationError extends Error {
  constructor() { super('OneDrive upload: missing or invalid confirmation'); }
}

function uploadParentMatches(receipt, destination) {
  if (!Object.hasOwn(receipt, 'parentReference')) return true;
  const parent = receipt.parentReference;
  return parent != null && typeof parent === 'object' && !Array.isArray(parent) &&
    (!Object.hasOwn(parent, 'driveId') || parent.driveId === destination.driveId) &&
    (!Object.hasOwn(parent, 'id') || parent.id === destination.folderId);
}

function requireUploadConfirmation(receipt, filename, byteLength, destination) {
  const normalizedFilename = value => typeof value === 'string' ? value.normalize('NFC').toLowerCase() : null;
  // A driveItem ID is the minimum receipt. If Graph supplies file or parent
  // metadata, it must not contradict what this request uploaded or where.
  // A body carrying an explicit error is never a successful receipt.
  const conflictingFacet = ['folder', 'remoteItem', 'deleted', 'package', 'error']
    .some(facet => receipt?.[facet] != null);
  const file = receipt?.file;
  const malformedFile = file != null && (typeof file !== 'object' || Array.isArray(file));
  if (typeof receipt?.id !== 'string' || !receipt.id.trim() || conflictingFacet || malformedFile ||
      (Object.hasOwn(receipt, 'name') && normalizedFilename(receipt.name) !== normalizedFilename(filename)) ||
      (Object.hasOwn(receipt, 'size') && receipt.size !== byteLength) ||
      !uploadParentMatches(receipt, destination)) throw new MissingUploadConfirmationError();
}

class MissingSheetsConfirmationError extends Error {
  constructor() { super('Google Sheets write: missing or invalid confirmation'); }
}

class UnverifiedSpreadsheetError extends Error {
  constructor() { super('Google Sheets read: spreadsheet identity could not be verified'); }
}

module.exports = { ProviderRequestError, MicrosoftTokenRefreshError, TelegramCredentialUnavailableError, TelegramSendUnconfirmedError,
  MissingUploadConfirmationError, MissingSheetsConfirmationError, UnverifiedSpreadsheetError,
  requireUploadConfirmation, isRateLimit, telegramShouldDefer, httpErrorStatus, telegramErrorStatus, telegramMessageErrorStatus,
  telegramDeliveryUncertain, telegramDefinitelyNotDelivered };
