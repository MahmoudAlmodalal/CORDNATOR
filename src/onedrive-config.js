'use strict';

const keys = ['MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MS_REFRESH_TOKEN'];

function oneDriveConfigStatus(env) {
  const missing = keys.filter(key => typeof env[key] !== 'string' || !env[key].trim());
  return { configured: missing.length === 0, incomplete: missing.length > 0 && missing.length < keys.length, missing };
}

module.exports = { oneDriveConfigStatus };
