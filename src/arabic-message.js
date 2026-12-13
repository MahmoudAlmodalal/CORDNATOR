'use strict';

// Normalize for interpretation only: the archived text remains untouched.
function analysisText(text) {
  return (text ?? '').normalize('NFKC').replace(/[\u064b-\u065f\u0670\u0640]/gu, '')
    .replace(/\s+/gu, ' ').trim();
}

const politeRequest = /^(?:يرجى|الرجاء|برجاء|نرجو|من فضلك|لو سمحت)(?:\s*[:،,]\s*|\s+)/u;
const questionLead = /^(?:أي|اي|هل|متى|كيف|ماذا|شو|وين|(?:ممكن|فيكي?)\s+(?:[أا]عرف|[أا]ت[أا]كد|[أا]س[أا]ل))(?=\s|[؟?]|$)/u;

// This is independent of punctuation so classification and reply outcome agree.
const startsWithQuestion = normalized => questionLead.test(normalized.replace(politeRequest, ''));

module.exports = { analysisText, politeRequest, startsWithQuestion };
