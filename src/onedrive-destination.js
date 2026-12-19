'use strict';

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
function sameDestination(a, b) {
  return a.driveId === b.driveId && a.folderId === b.folderId;
}
function workbookUploadUrl(destination, filename) {
  if (!validDestination(destination)) throw new Error('OneDrive destination could not be verified');
  const { driveId, folderId } = destination;
  return `${endpoint}/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(filename)}:/content`;
}

module.exports = { folderMetadataUrl, validDestination, readFolderMetadata, parseSavedDestination, sameDestination, workbookUploadUrl };
