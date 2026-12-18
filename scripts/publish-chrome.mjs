import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';

const [version, zipPath] = process.argv.slice(2);
const { CHROME_ACCESS_TOKEN, CHROME_EXTENSION_ID, CHROME_PUBLISHER_ID } = process.env;

const api = 'https://chromewebstore.googleapis.com';
const item = `publishers/${encodeURIComponent(CHROME_PUBLISHER_ID)}/items/${encodeURIComponent(CHROME_EXTENSION_ID)}`;
const activeStates = ['PENDING_REVIEW', 'STAGED'];

async function request(endpoint, { method = 'GET', body, contentType } = {}) {
  const headers = { Authorization: `Bearer ${CHROME_ACCESS_TOKEN}` };
  if (contentType) headers['Content-Type'] = contentType;

  const response = await fetch(`${api}${endpoint}`, {
    method, headers, body, redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = result?.error?.message ?? response.statusText;
    throw new Error(`${method} ${endpoint} returned HTTP ${response.status}: ${detail}`);
  }
  if (result?.itemId !== CHROME_EXTENSION_ID) {
    throw new Error(`${method} ${endpoint} did not return the expected Chrome item ID.`);
  }
  return result;
}

function fetchStatus() {
  return request(`/v2/${item}:fetchStatus`);
}

function hasVersion(revision) {
  return revision?.distributionChannels?.some(channel => channel.crxVersion === version);
}

async function publish() {
  if (!version || !zipPath || !CHROME_ACCESS_TOKEN || !CHROME_EXTENSION_ID || !CHROME_PUBLISHER_ID) {
    throw new Error('Provide the Chrome version, ZIP, publisher ID, extension ID and access token.');
  }

  const current = await fetchStatus();
  const published = current.publishedItemRevisionStatus;
  const submitted = current.submittedItemRevisionStatus;
  console.log(`Chrome publisher access verified. Published versions: ${published?.distributionChannels?.map(channel => channel.crxVersion).join(', ') || 'none'}.`);
  if (hasVersion(published)) {
    console.log(`Chrome ${version} is already published (${published.state}).`);
    return;
  }
  if (activeStates.includes(submitted?.state)) {
    if (!hasVersion(submitted)) {
      throw new Error(`Chrome already has a submission in ${submitted.state}. Check it in the Developer Dashboard before uploading.`);
    }
    console.log(`Chrome ${version} is already submitted (${submitted.state}).`);
    return;
  }

  const upload = await request(`/upload/v2/${item}:upload`, {
    method: 'POST', body: await readFile(zipPath), contentType: 'application/zip',
  });
  if (upload.crxVersion && upload.crxVersion !== version) {
    throw new Error(`Chrome received version ${upload.crxVersion}, expected ${version}.`);
  }

  let uploadState = upload.uploadState;
  for (let attempt = 0; attempt < 24 && uploadState === 'IN_PROGRESS'; attempt++) {
    await setTimeout(5_000);
    uploadState = (await fetchStatus()).lastAsyncUploadState ?? 'IN_PROGRESS';
  }
  if (uploadState !== 'SUCCEEDED') {
    throw new Error(`Chrome upload did not complete successfully (${uploadState}).`);
  }

  const submission = await request(`/v2/${item}:publish`, { method: 'POST' });
  console.log(`Chrome publish returned ${submission.state} for ${version}.`);
  for (let attempt = 0; attempt < 6; attempt++) {
    const status = await fetchStatus();
    const live = status.publishedItemRevisionStatus;
    const pending = status.submittedItemRevisionStatus;
    if (hasVersion(live)) {
      console.log(`Chrome ${version} is published (${live.state}).`);
      return;
    }
    if (hasVersion(pending)) {
      if (!activeStates.includes(pending.state)) {
        throw new Error(`Chrome ${version} submission is ${pending.state}.`);
      }
      console.log(`Chrome ${version} submission verified (${pending.state}).`);
      return;
    }
    await setTimeout(5_000);
  }
  throw new Error(`Chrome accepted the publish request (${submission.state}), but fetchStatus did not confirm version ${version}.`);
}

await publish();
