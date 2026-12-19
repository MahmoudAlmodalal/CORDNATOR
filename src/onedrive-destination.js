'use strict';

const { readExportAttemptResult } = require('./export-receipts');
const destinationKey = 'export_onedrive_destination';

const endpoint = 'https://graph.microsoft.com/v1.0';
const folderMetadataUrl = `${endpoint}/me/drive/root:/${encodeURIComponent('متابعة المدربين')}?$select=id,parentReference,folder,remoteItem`;

// Reject anything that could change the structure of a Graph path.
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_!-][A-Za-z0-9_.!-]{0,254}$/u.test(id);
const validDestination = value => validId(value?.driveId) && validId(value?.folderId);
function readFolderMetadata(receipt) {
  const destination = { driveId: receipt?.parentReference?.driveId, folderId: receipt?.id };
  return receipt?.folder && typeof receipt.folder === 'object' && !Array.isArray(receipt.folder) &&
    receipt.remoteItem == null && validDestination(destination) ? destination : null;
}
function parseSavedDestination(value) {
  try {
    const destination = JSON.parse(value);
    return validDestination(destination) ? destination : null;
  } catch { return null; }
}
// Shared by the upload queue and the offline backup checker. Only
// explicit authentication-only errors prove that no file request began.
function readDestinationBinding(select) {
  const saved = select.get(destinationKey)?.value;
  if (select.get('export_pending')?.value == null) {
    return { destination: null, issue: saved == null ? null : 'orphan' };
  }
  if (saved != null) {
    const destination = parseSavedDestination(saved);
    return { destination, issue: destination ? null : 'unverified' };
  }
  const previousIssue = select.get('export_last_issue')?.value;
  const priorWrite = select.get('export_archive_uploaded')?.value != null ||
    select.get('export_archive_snapshot')?.value != null ||
    (previousIssue != null && readExportAttemptResult(previousIssue)?.stage !== 'auth');
  return { destination: null, issue: priorWrite ? 'legacy' : null };
}

function sameDestination(a, b) {
  return a.driveId === b.driveId && a.folderId === b.folderId;
}
function workbookUploadUrl(destination, filename) {
  if (!validDestination(destination)) throw new Error('OneDrive destination could not be verified');
  const { driveId, folderId } = destination;
  return `${endpoint}/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(filename)}:/content`;
}

module.exports = { folderMetadataUrl, validDestination, readFolderMetadata, readDestinationBinding, destinationKey,
  sameDestination, workbookUploadUrl };
