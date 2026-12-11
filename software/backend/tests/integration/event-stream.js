import assert from 'node:assert/strict';

export async function openEventStream(origin, headers = {}) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
  const response = await fetch(origin + '/api/v1/events', { headers, signal });
  if (response.status !== 200) {
    const body = await response.text();
    assert.fail(`Expected an event stream, received ${response.status} ${body}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    status: response.status,
    headers: response.headers,
    close: () => controller.abort(),
    async read() {
      let end = buffer.indexOf('\n\n');
      while (end === -1) {
        const { done, value } = await reader.read();
        if (done) {
          assert.equal(buffer, '', 'the stream ended in the middle of a frame');
          return null;
        }
        buffer += decoder.decode(value, { stream: true });
        end = buffer.indexOf('\n\n');
      }
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return frame;
    },
  };
}

export async function assertEventHandshake(stream) {
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(stream.headers.get('cache-control'), 'no-store, no-transform');
  assert.match(await stream.read(), /^: .+/);
  assert.equal(await stream.read(), 'retry: 3000');
}

export async function readPendingEvent(stream) {
  const frame = await stream.read();
  assert.match(frame, /^event: borrowing\.pending\ndata: [^\n]+$/);
  return JSON.parse(frame.slice(frame.indexOf('data: ') + 6));
}

export async function readConfirmedFrame(stream, { borrowingId, copyId }) {
  const frame = await stream.read();
  assert.equal(frame, `event: borrowing.confirmed\ndata: ${JSON.stringify({ borrowingId, copyId })}`);
  return frame;
}

export async function readReturnedFrame(stream, { borrowingId, copyId }, sectionId) {
  const frame = await stream.read();
  assert.equal(frame, `event: copy.returned\ndata: ${JSON.stringify({ borrowingId, copyId, sectionId })}`);
  return frame;
}

export async function readResolutionRequiredFrame(stream, { weightEventId, sectionId, direction, resolutionStatus }) {
  const frame = await stream.read();
  assert.equal(frame, `event: weight-event.resolution-required\ndata: ${JSON.stringify({
    weightEventId, sectionId, direction, resolutionStatus,
  })}`);
  return frame;
}
