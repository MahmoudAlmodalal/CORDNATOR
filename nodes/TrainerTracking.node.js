'use strict';

const { readFileSync } = require('node:fs');
const { run } = require('../src/runtime');
const deletedCard = Symbol('deleted Telegram card');

function telegramApi(context, credential, chatId) {
  const endpoint = credential.baseUrl || 'https://api.telegram.org';
  async function post(method, body, ignorable) {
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
      });
    } catch {
      // The underlying request URL contains the bot token.
      throw new Error(`Telegram ${method}: connection failed`);
    }
    if (response.body?.ok) return response.body.result;
    const description = String(response.body?.description || '');
    if (response.statusCode === 400 && method === 'editMessageText' && /message to edit not found/i.test(description)) {
      return deletedCard;
    }
    if (response.statusCode === 400 && ignorable?.test(description)) return;
    throw new Error(`Telegram ${method}: HTTP ${response.statusCode}`);
  }
  return {
    async card(id, card) {
      if (id != null) {
        const edited = await post('editMessageText', { chat_id: chatId, message_id: id, ...card }, /message is not modified/i);
        if (edited !== deletedCard) return id;
      }
      const sent = await post('sendMessage', { chat_id: chatId, ...card });
      return sent.message_id;
    },
    async answer(queryId) {
      await post('answerCallbackQuery', { callback_query_id: queryId }, /query is too old|query ID is invalid/i);
    },
    async send(text) {
      await post('sendMessage', { chat_id: chatId, text });
    },
  };
}

function googleSheetsApi(context) {
  const endpoint = 'https://sheets.googleapis.com/v4/spreadsheets/';
  const credential = 'googleSheetsOAuth2Api';
  const request = options => context.helpers.httpRequestWithAuthentication.call(context, credential, {
    ...options, timeout: 30000, json: true,
  });
  return {
    read: id => request({
      method: 'GET', url: endpoint + encodeURIComponent(id),
      qs: { fields: 'sheets(properties(sheetId,title,gridProperties(rowCount)),data(rowData(values(userEnteredValue,note,dataValidation))))' },
    }),
    write: (id, requests) => request({
      method: 'POST', url: endpoint + encodeURIComponent(id) + ':batchUpdate', body: { requests },
    }),
  };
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
    const coordinatorId = process.env.COORDINATOR_TELEGRAM_ID;
    const chatId = process.env.COORDINATOR_CHAT_ID;
    if (!/^\d+$/.test(coordinatorId || '') || !/^\d+$/.test(chatId || '') || chatId !== coordinatorId) {
      throw new Error('Set both coordinator IDs to the same positive private Telegram ID');
    }
    const credential = await this.getCredentials('telegramApi');
    const api = {
      ...telegramApi(this, credential, chatId),
      sheets: googleSheetsApi(this),
      upload: async (filename, buffer) => {
        const path = ['متابعة المدربين', filename].map(encodeURIComponent).join('/');
        await this.helpers.httpRequestWithAuthentication.call(this, 'microsoftOAuth2Api', {
          method: 'PUT', url: `https://graph.microsoft.com/v1.0/me/drive/root:/${path}:/content`,
          headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
          body: buffer, timeout: 30000,
        });
      },
    };
    const trainers = JSON.parse(readFileSync('/etc/tracker/trainers.json', 'utf8'));
    const operation = this.getNodeParameter('operation', 0);
    const item = this.getInputData()[0];
    const scheduledAt = operation === 'tick' && item.json.timestamp ? new Date(item.json.timestamp) : null;
    await run({
      filename: '/home/node/.n8n/trainer-tracking.sqlite',
      trainers, config: { coordinatorId, chatId }, update: operation === 'tick' ? undefined : item.json, api,
      now: scheduledAt && Number.isFinite(scheduledAt.getTime()) ? scheduledAt : undefined,
    });
    return [[{ json: { operation } }]];
  }
}

module.exports = { TrainerTracking, telegramApi };
