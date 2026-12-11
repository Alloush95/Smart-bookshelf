import { isInventoryId } from './inventory.service.js';

const maxSubscribers = 32;
const heartbeatMs = 15_000;
const retryMs = 3000;
const maxFrameBytes = 512;
const subscribers = new Set();
let heartbeat;
let shuttingDown = false;

function unsubscribe(response) {
  subscribers.delete(response);
  if (subscribers.size === 0 && heartbeat) {
    clearInterval(heartbeat);
    heartbeat = undefined;
  }
}

function disconnect(response) {
  unsubscribe(response);
  try { response.destroy(); } catch { /* The connection is already unusable. */ }
}

function writeFrame(response, frame) {
  try {
    if (!response.destroyed && !response.writableEnded && response.write(frame)) return;
  } catch {
    // A broken socket must not interrupt delivery to the remaining subscribers.
  }
  disconnect(response);
}

function broadcast(frame) {
  for (const response of subscribers) writeFrame(response, frame);
}

export function subscribeToEvents(response) {
  if (shuttingDown) return 'EVENT_STREAM_UNAVAILABLE';
  if (subscribers.size >= maxSubscribers) return 'EVENT_STREAM_FULL';

  response.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
  });
  subscribers.add(response);
  response.once('close', () => unsubscribe(response));
  response.once('error', () => disconnect(response));
  try {
    response.flushHeaders();
    writeFrame(response, `: connected\n\nretry: ${retryMs}\n\n`);
  } catch {
    disconnect(response);
  }
  if (subscribers.size && !heartbeat) {
    heartbeat = setInterval(() => broadcast(': keep-alive\n\n'), heartbeatMs);
    heartbeat.unref();
  }
  return null;
}

export function publishBorrowingPending({ borrowingId, copyId, weightEventId }) {
  if ([borrowingId, copyId, weightEventId].some((id) => typeof id !== 'string' || !isInventoryId(id))) return;
  const frame = `event: borrowing.pending\ndata: ${JSON.stringify({ borrowingId, copyId, weightEventId })}\n\n`;
  if (Buffer.byteLength(frame) <= maxFrameBytes) broadcast(frame);
}

export function publishBorrowingConfirmed({ borrowingId, copyId }) {
  if ([borrowingId, copyId].some((id) => typeof id !== 'string' || !isInventoryId(id))) return;
  const frame = `event: borrowing.confirmed\ndata: ${JSON.stringify({ borrowingId, copyId })}\n\n`;
  if (Buffer.byteLength(frame) <= maxFrameBytes) broadcast(frame);
}

export function publishCopyReturned({ borrowingId, copyId, sectionId }) {
  if ([borrowingId, copyId, sectionId].some((id) => typeof id !== 'string' || !isInventoryId(id))) return;
  const frame = `event: copy.returned\ndata: ${JSON.stringify({ borrowingId, copyId, sectionId })}\n\n`;
  if (Buffer.byteLength(frame) <= maxFrameBytes) broadcast(frame);
}

export function publishWeightEventResolutionRequired({ weightEventId, sectionId, direction, resolutionStatus }) {
  if ([weightEventId, sectionId].some((id) => typeof id !== 'string' || !isInventoryId(id))) return;
  if (direction !== 'removal' && direction !== 'return') return;
  if (resolutionStatus !== 'unmatched' && resolutionStatus !== 'awaiting_admin_resolution' &&
      !(direction === 'removal' && resolutionStatus === 'awaiting_candidate_selection')) return;
  const frame = `event: weight-event.resolution-required\ndata: ${JSON.stringify({
    weightEventId, sectionId, direction, resolutionStatus,
  })}\n\n`;
  if (Buffer.byteLength(frame) <= maxFrameBytes) broadcast(frame);
}

export function closeEventStreams() {
  shuttingDown = true;
  for (const response of subscribers) {
    unsubscribe(response);
    try { response.end(); } catch { disconnect(response); }
  }
}
