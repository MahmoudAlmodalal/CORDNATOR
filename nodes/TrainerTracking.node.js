'use strict';

const { readFileSync } = require('node:fs');
const { run } = require('../src/runtime');
const { coordinatorConfig } = require('../src/coordinator-config');
const { ProviderRequestError, TelegramCredentialUnavailableError, TelegramSendUnconfirmedError, MissingSheetsConfirmationError,
  MissingUploadConfirmationError, UnverifiedSpreadsheetError, requireUploadConfirmation, httpErrorStatus, telegramErrorStatus, telegramMessageErrorStatus } = require('../src/provider-errors');
const { folderMetadataUrl, readFolderMetadata, workbookUploadUrl, expectedDestination } = require('../src/onedrive-destination');
const { usableMessageId, forwardedCopyReply } = require('../src/archive');
const deletedCard = Symbol('deleted Telegram card');

function telegramApi(context, credential, chatId) {
  const endpoint = credential.baseUrl || 'https://api.telegram.org';
  async function post(method, body, ignorable) {
    const unconfirmed = detail => method === 'sendMessage'
      ? new TelegramSendUnconfirmedError(detail) : new Error(`Telegram ${method}: ${detail}`);
    let response;
    try {
      response = await context.helpers.httpRequest({
        method: 'POST',
        url: `${endpoint}/bot${credential.accessToken}/${method}`,
        body,
        json: true,
        timeout: 15000,
        returnFullResponse: true,
        ignoreHttpStatusErrors: true,
        disableFollowRedirect: true,
      });
    } catch {
      // The underlying request URL contains the bot token.
      throw unconfirmed('connection failed');
    }
    if (!response || typeof response !== 'object') throw unconfirmed('invalid response');
    // A redirect is not a Bot API receipt, even if its body claims success
    // or contains an error code that would otherwise permit a replacement.
    if (/^3\d\d$/u.test(String(response.statusCode))) throw unconfirmed('redirect response without confirmation');
    const complete = response.statusCode === 200 || response.statusCode === '200';
    // Accepted, partial or otherwise non-final HTTP responses cannot
    // establish delivery, even if they contain a plausible Telegram result.
    if (!complete && /^2\d\d$/u.test(String(response.statusCode))) throw unconfirmed('incomplete response without confirmation');
    const status = method === 'sendMessage' ? telegramMessageErrorStatus(response.statusCode, response.body)
      : telegramErrorStatus(response.statusCode, response.body?.error_code);
    if (status == null && complete && response.body?.ok === true) {
      const sent = response.body.result;
      const recipient = sent?.chat?.id;
      const sameChat = Number.isSafeInteger(recipient) && String(recipient) === String(body.chat_id);
      if (method === 'sendMessage') {
        if (!usableMessageId(sent?.message_id)) throw unconfirmed('missing or invalid message ID');
        if (!sameChat) throw unconfirmed('missing or mismatched chat confirmation');
      }
      if (method === 'editMessageText' && (sent?.message_id !== body.message_id || !sameChat)) {
        throw new Error('Telegram editMessageText: missing or mismatched card confirmation');
      }
      return sent;
    }
    if (method === 'sendMessage' && status == null && response.body?.ok !== false) throw unconfirmed('invalid response');
    const description = response.body?.ok === true ? '' : String(response.body?.description || '');
    if (status === 400 && method === 'editMessageText' && /message to edit not found/i.test(description)) {
      return deletedCard;
    }
    if (status === 400 && ignorable?.test(description)) return;
    const header = Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === 'retry-after')?.[1];
    throw new ProviderRequestError(`Telegram ${method}`, status, response.body?.parameters?.retry_after, header);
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
  };
}

async function providerRequest(context, credential, action, options) {
  try {
    return await context.helpers.httpRequestWithAuthentication.call(context, credential, options);
  } catch (error) {
    // Never pass through an error carrying the authenticated URL, headers or payload.
    const status = [error?.statusCode, error?.httpCode, error?.response?.statusCode, error?.response?.status]
      .map(httpErrorStatus).find(value => value != null);
    const headers = error?.response?.headers ?? error?.headers ?? {};
    const retryAfter = [429, 503].includes(status)
      ? Object.entries(headers).find(([key]) => key.toLowerCase() === 'retry-after')?.[1] : null;
    throw new ProviderRequestError(action, status, retryAfter);
  }
}

function googleSheetsApi(context) {
  const endpoint = 'https://sheets.googleapis.com/v4/spreadsheets/';
  const credential = 'googleSheetsOAuth2Api';
  const request = async (action, options) => {
    const writing = options.method === 'POST';
    const unconfirmed = () => writing ? new MissingSheetsConfirmationError() : new UnverifiedSpreadsheetError();
    let response;
    try {
      response = await providerRequest(context, credential, action, {
        ...options, timeout: 30000, json: true, disableFollowRedirect: true, returnFullResponse: true,
      });
    } catch (error) {
      // A statusless write does not establish whether the batch reached
      // Google. Re-read before retrying instead of confirming the write.
      if (writing && error instanceof ProviderRequestError && error.status == null) throw unconfirmed();
      throw error;
    }
    const rejected = httpErrorStatus(response?.statusCode);
    if (rejected != null) {
      const retryAfter = [429, 503].includes(rejected)
        ? Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === 'retry-after')?.[1] : null;
      throw new ProviderRequestError(action, rejected, retryAfter);
    }
    // Do not accept a redirect, partial or asynchronous response as a
    // completed read or write, even if its body resembles a receipt.
    if (response?.statusCode !== 200 || response.body?.error != null) throw unconfirmed();
    return response.body;
  };
  return {
    async read(id) {
      const workbook = await request('Google Sheets read', {
        method: 'GET', url: endpoint + encodeURIComponent(id),
        qs: { fields: 'spreadsheetId,sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)),merges(sheetId,startRowIndex,endRowIndex,startColumnIndex,endColumnIndex),data(startRow,startColumn,rowData(values(userEnteredValue,effectiveValue,note,dataValidation))))' },
      });
      // A workbook with similar tabs is not proof that it is the requested file.
      if (workbook?.spreadsheetId !== id) throw new UnverifiedSpreadsheetError();
      return workbook;
    },
    async write(id, requests) {
      const receipt = await request('Google Sheets write', {
        method: 'POST', url: endpoint + encodeURIComponent(id) + ':batchUpdate', body: { requests },
      });
      // Google returns one response object per request, even when empty.
      if (receipt?.spreadsheetId !== id || !Array.isArray(receipt.replies) || receipt.replies.length !== requests.length ||
          receipt.replies.some(reply => reply === null || typeof reply !== 'object' || Array.isArray(reply))) {
        throw new MissingSheetsConfirmationError();
      }
      return receipt;
    },
  };
}

function oneDriveUpload(context, env = {}) {
  // Keep the authenticated folder check and workbook upload on their
  // verified Graph URLs; a redirect is not a confirmation.
  const request = (action, options) => providerRequest(context, 'microsoftOAuth2Api', action, {
    ...options, timeout: 30000, disableFollowRedirect: true,
  });
  function jsonBody(receipt) {
    if (typeof receipt === 'string' || Buffer.isBuffer(receipt)) {
      try { return JSON.parse(receipt.toString()); } catch { return null; }
    }
    return receipt;
  }
  return Object.assign(async (filename, buffer, destination) => {
    const url = workbookUploadUrl(destination, filename);
    const action = 'OneDrive upload';
    let response;
    try {
      response = await request(action, {
        method: 'PUT', url, returnFullResponse: true,
        headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
        body: buffer,
      });
    } catch (error) {
      // Without an HTTP result, the authenticated helper does not establish
      // whether the file request started or whether OneDrive received it.
      if (error instanceof ProviderRequestError && error.status == null) throw new MissingUploadConfirmationError();
      throw error;
    }
    const status = response?.statusCode;
    const rejected = httpErrorStatus(status);
    if (rejected != null) {
      const retryAfter = [429, 503].includes(rejected)
        ? Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === 'retry-after')?.[1] : null;
      throw new ProviderRequestError(action, rejected, retryAfter);
    }
    // An accepted response (202) isn't proof that the workbook is already present.
    if (status !== 200 && status !== 201) throw new MissingUploadConfirmationError();
    requireUploadConfirmation(jsonBody(response.body), filename, buffer.byteLength, destination);
  }, {
    expectedDestination: expectedDestination(env),
    async resolveDestination() {
      const action = 'OneDrive folder lookup';
      const response = await request(action, {
        method: 'GET', url: folderMetadataUrl, json: true, returnFullResponse: true,
      });
      const status = response?.statusCode;
      const rejected = httpErrorStatus(status);
      if (rejected != null) {
        const retryAfter = [429, 503].includes(rejected)
          ? Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === 'retry-after')?.[1] : null;
        throw new ProviderRequestError(action, rejected, retryAfter);
      }
      // A pending or partial response cannot verify the upload destination.
      return status === 200 ? readFolderMetadata(jsonBody(response.body)) : null;
    },
  });
}

/** @param {{getCredentials: Function, helpers: {httpRequest: Function, httpRequestWithAuthentication: Function}, getNodeParameter: Function, getInputData: Function}} context */
async function executeTracker(context, {
  filename = '/home/node/.n8n/trainer-tracking.sqlite',
  env = process.env,
  readTrainers = () => JSON.parse(readFileSync('/etc/tracker/trainers.json', 'utf8')),
  clock = Date.now,
} = {}) {
  const operation = context.getNodeParameter('operation', 0);
  if (operation !== 'update' && operation !== 'tick') throw Error('Unsupported Trainer Tracking operation');
  const input = context.getInputData()?.[0]?.json;
  if (operation === 'update' && (!input || typeof input !== 'object' || Array.isArray(input))) {
    throw Error('Telegram update must be an object');
  }
  const config = coordinatorConfig(env);
  let trainers;
  // A missing or malformed file is not an empty directory. Keep private
  // diagnostics available; runtime rejects processing with this value.
  try { trainers = readTrainers(); } catch { trainers = null; }
  // Resolve the credential only when Telegram has work. A lookup failure
  // should be a Telegram delivery error, not an aborted OneDrive/Sheets run.
  let telegramClient;
  const telegram = () => telegramClient ??= (async () => {
    let credential;
    try { credential = await context.getCredentials('telegramApi'); } catch {
      throw new TelegramCredentialUnavailableError();
    }
    if (typeof credential?.accessToken !== 'string' || !credential.accessToken.trim()) {
      throw new TelegramCredentialUnavailableError();
    }
    return telegramApi(context, credential, config.chatId);
  })();
  const api = {
    card: async (id, payload, beforeReplacement) => (await telegram()).card(id, payload, beforeReplacement),
    answer: async (id, text) => (await telegram()).answer(id, text),
    send: async (text, replyTo) => (await telegram()).send(text, replyTo),
    sheets: googleSheetsApi(context),
    upload: oneDriveUpload(context, env),
  };
  const timestamp = operation === 'tick' ? input?.timestamp : null;
  const scheduledAt = typeof timestamp === 'string' || typeof timestamp === 'number' ? new Date(timestamp) : null;
  await run({
    filename, trainers, config, update: operation === 'tick' ? undefined : input, api, clock,
    // Keep the trigger's timestamp for /sync only; reminders use execution time.
    scheduledAt: scheduledAt && Number.isFinite(scheduledAt.getTime()) ? scheduledAt : undefined,
  });
  return [[{ json: { operation } }]];
}

class TrainerTracking {
  description = {
    displayName: 'Trainer Tracking',
    name: 'trainerTracking',
    group: ['transform'],
    version: 1,
    description: 'Archives forwarded trainer messages, updates assignments and exports workbooks',
    defaults: { name: 'Trainer Tracking' },
    inputs: ['main'],
    outputs: ['main'],
    credentials: [
      { name: 'telegramApi', required: true },
      { name: 'microsoftOAuth2Api', required: true },
      { name: 'googleSheetsOAuth2Api', required: false },
    ],
    properties: [{
      displayName: 'Operation',
      name: 'operation',
      type: 'options',
      options: [
        { name: 'Process Telegram Update', value: 'update' },
        { name: 'Check Scheduled Work', value: 'tick' },
      ],
      default: 'update',
    }],
  };

  /** @this {{getCredentials: Function, helpers: {httpRequest: Function, httpRequestWithAuthentication: Function}, getNodeParameter: Function, getInputData: Function}} */
  async execute() {
    return executeTracker(this);
  }
}

module.exports = { TrainerTracking, executeTracker, telegramApi, googleSheetsApi, oneDriveUpload };
