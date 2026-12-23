'use strict';

const { readExportAttemptResult } = require('./export-receipts');
const destinationKey = 'export_onedrive_destination';
const lastDestinationKey = 'export_onedrive_last_destination';

const endpoint = 'https://graph.microsoft.com/v1.0';
const folderMetadataUrl = `${endpoint}/me/drive/root:/${encodeURIComponent('متابعة المدربين')}?$select=id,parentReference,folder,remoteItem,file,deleted,package`;

// Reject anything that could change the structure of a Graph path.
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_!-][A-Za-z0-9_.!-]{0,254}$/u.test(id);
const validDestination = value => validId(value?.driveId) && validId(value?.folderId);
function readFolderMetadata(receipt) {
  const destination = { driveId: receipt?.parentReference?.driveId, folderId: receipt?.id };
  // A folder-shaped response must not also identify a file, deleted item,
  // remote item, package or an explicit error. Null optional facets are absent in Graph.
  const conflictingFacet = ['remoteItem', 'file', 'deleted', 'package', 'error'].some(facet => receipt?.[facet] != null);
  return receipt?.folder && typeof receipt.folder === 'object' && !Array.isArray(receipt.folder) &&
    !conflictingFacet && validDestination(destination) ? destination : null;
}
// Only an operator-provided pair of identifiers can establish an old
// destination; a lookup of the currently authenticated account cannot.
function expectedDestination(env = {}) {
  const driveId = env.ONEDRIVE_EXPECTED_DRIVE_ID;
  const folderId = env.ONEDRIVE_EXPECTED_FOLDER_ID;
  if ((driveId == null || driveId === '') && (folderId == null || folderId === '')) return undefined;
  const destination = { driveId, folderId };
  return validDestination(destination) ? destination : null;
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
  const last = select.get(lastDestinationKey)?.value;
  const lastDestination = last == null ? null : parseSavedDestination(last);
  const legacySuccessUnbound = last == null && saved == null && select.get('export_last_success')?.value != null;
  // A completed pair establishes a durable boundary, separate from the
  // pending pin. A corrupt or contradictory saved boundary cannot authorize
  // the current connection to adopt a different destination.
  if (last != null && !lastDestination) return { destination: null, lastDestination: null, issue: 'unverified' };
  if (select.get('export_pending')?.value == null) {
    return { destination: null, lastDestination, legacySuccessUnbound, issue: saved == null ? null : 'orphan' };
  }
  if (saved != null) {
    const destination = parseSavedDestination(saved);
    const conflict = Boolean(destination && lastDestination && !sameDestination(destination, lastDestination));
    return { destination, lastDestination, conflict, issue: destination && !conflict ? null : 'unverified' };
  }
  const previousIssue = select.get('export_last_issue')?.value;
  const priorWrite = select.get('export_archive_uploaded')?.value != null ||
    select.get('export_archive_snapshot')?.value != null ||
    (previousIssue != null && readExportAttemptResult(previousIssue)?.stage !== 'auth');
  return { destination: null, lastDestination, legacySuccessUnbound, issue: priorWrite ? 'legacy' : null };
}

// Report and upload share the same comparison, without a network request.
// Matching a saved target is not proof that current Graph credentials reach it.
function expectedDestinationStatus(binding, expected) {
  if (expected === undefined) return null;
  if (!validDestination(expected)) return 'invalid';
  const { destination, lastDestination, issue } = binding;
  if (issue) return 'unverified';
  if ((destination && !sameDestination(expected, destination)) ||
      (lastDestination && !sameDestination(expected, lastDestination))) return 'mismatch';
  return destination || lastDestination ? 'matched' : 'awaiting';
}

const lookupStatuses = new Set([401, 403, 404, 429, 503]);
function destinationLookupIssue(status) {
  return lookupStatuses.has(status) ? `lookup:${status}` : 'unverified';
}
function readDestinationIssue(value) {
  if (value == null || ['changed', 'legacy', 'legacy_success', 'expected_invalid', 'expected_mismatch'].includes(value)) return { reason: value ?? null, lookupStatus: null };
  const lookup = typeof value === 'string' && /^lookup:(401|403|404|429|503)$/u.exec(value);
  // Never interpolate a saved value into the report or provider URL.
  return { reason: 'unverified', lookupStatus: lookup ? Number(lookup[1]) : null };
}

function sameDestination(a, b) {
  return a.driveId === b.driveId && a.folderId === b.folderId;
}
function workbookUploadUrl(destination, filename) {
  if (!validDestination(destination)) throw new Error('OneDrive destination could not be verified');
  const { driveId, folderId } = destination;
  return `${endpoint}/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(filename)}:/content`;
}

module.exports = { folderMetadataUrl, validDestination, readFolderMetadata, readDestinationBinding, destinationKey, lastDestinationKey, expectedDestination, expectedDestinationStatus,
  sameDestination, workbookUploadUrl, destinationLookupIssue, readDestinationIssue };
