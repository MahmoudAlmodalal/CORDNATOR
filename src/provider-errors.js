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

class ProviderRequestError extends Error {
  constructor(action, responseStatus, retryAfter = null) {
    const status = httpErrorStatus(responseStatus);
    super(`${action}: ${status ? `HTTP ${status}` : 'request failed'}`);
    this.status = status;
    const supplied = typeof retryAfter === 'string' || typeof retryAfter === 'number' ? String(retryAfter).trim() : '';
    const delay = /^\d{1,10}$/u.test(supplied) ? Number(supplied) : NaN;
    const retryable = status === 429 || status === 503;
    this.retryAfterSeconds = retryable && delay <= 0x7fffffff ? delay : null;
    this.retryAfterAt = retryable ? retryDate(supplied) : null;
  }
}

const isRateLimit = error => error instanceof ProviderRequestError && error.status === 429;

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

function requireUploadConfirmation(receipt, filename, byteLength) {
  const normalizedFilename = value => typeof value === 'string' ? value.normalize('NFC').toLowerCase() : null;
  // A driveItem ID is the minimum receipt. If Graph supplies file metadata,
  // don't accept a receipt that contradicts what this request uploaded.
  if (typeof receipt?.id !== 'string' || !receipt.id.trim() ||
      (Object.hasOwn(receipt, 'name') && normalizedFilename(receipt.name) !== normalizedFilename(filename)) ||
      (Object.hasOwn(receipt, 'size') && receipt.size !== byteLength)) throw new MissingUploadConfirmationError();
}

class MissingSheetsConfirmationError extends Error {
  constructor() { super('Google Sheets write: missing or invalid confirmation'); }
}

class UnverifiedSpreadsheetError extends Error {
  constructor() { super('Google Sheets read: spreadsheet identity could not be verified'); }
}

module.exports = { ProviderRequestError, TelegramCredentialUnavailableError, TelegramSendUnconfirmedError,
  MissingUploadConfirmationError, MissingSheetsConfirmationError, UnverifiedSpreadsheetError,
  requireUploadConfirmation, isRateLimit, httpErrorStatus, telegramErrorStatus, telegramDeliveryUncertain, telegramDefinitelyNotDelivered };
