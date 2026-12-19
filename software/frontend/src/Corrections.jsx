import { useState } from 'react';
import { usePage } from './Browse.jsx';
import { api } from './api.js';
import { selectionDecision, selectableGroup } from './sectionProof.js';

export function Evidence({ event }) {
  const { reading: r, baseline: b } = event;
  return (
    <div className="evidence">
      <strong>
        {event.direction} · {event.resolutionStatus.replaceAll('_', ' ')}
      </strong>
      <p>
        {event.previousWeightGrams} → {event.currentWeightGrams} g · Difference {event.deltaWeightGrams} g
      </p>
      <p>
        Detected {event.detectedAt} · {event.weightEventId}
      </p>
      {event.resolvedAt && <p>Resolved {event.resolvedAt}</p>}
      <p>
        Current baseline {b.baselineWeightGrams ?? '—'} g · {b.baselineVerifiedAt ?? 'unverified'} ·{' '}
        {b.requiresReconciliation ? 'on hold' : 'monitoring'}
      </p>
      <details>
        <summary>Sensor evidence and decision history</summary>
        <p>Baseline reading {b.baselineReadingId ?? '—'}</p>
        <p>
          Reading {r.readingId} · {r.weightGrams} g · {r.stable ? 'stable' : 'unstable'} ·{' '}
          {r.processingStatus}
        </p>
        <p>
          {r.sensorId} · Device {r.deviceId} · Sequence {r.sequence} · Section {r.sectionId}
        </p>
        <p>
          Measured {r.measuredAt} · Received {r.receivedAt}
        </p>
        <p>Confirmed copies {event.confirmedCopyIds.join(', ') || '—'}</p>
        {event.resolutionHistory.map((entry, i) => (
          <p key={i}>
            {entry.createdAt} · {entry.action} · {entry.reason}
          </p>
        ))}
      </details>
    </div>
  );
}

function EventDecision({ event, run, inspect }) {
  const returning = event.direction === 'return';
  const open = !['resolved', 'dismissed'].includes(event.resolutionStatus) && !event.confirmedCopyIds.length;
  return (
    <>
      <Evidence event={event} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const fields = new FormData(e.currentTarget);
          run(
            () =>
              api.resolveEvent(
                event.weightEventId,
                selectionDecision(event, fields.get('group'), fields.has('confirmed')),
              ),
            returning
              ? 'Return verified. Check borrowing history.'
              : 'Removal recorded. Confirm each pending loan.',
          );
        }}
      >
        {event.candidateCombinations.map((group, i) => {
          const enabled = open && selectableGroup(event, group);
          return (
            <label className="offer" key={i}>
              <input type="radio" name="group" value={i} required disabled={!enabled} />
              {group.map((copy) => (
                <span key={copy.copyId}>
                  {copy.title} · {copy.copyId}
                  {copy.originalSectionId && ' · Original section ' + copy.originalSectionId}
                </span>
              ))}
              {!enabled && <small>Unavailable for selection</small>}
            </label>
          );
        })}
        {open && event.candidateCombinations.some((group) => selectableGroup(event, group)) && (
          <>
            <label>
              <input type="checkbox" required name="confirmed" />{' '}
              {returning
                ? 'I checked every returned copy in its original section.'
                : 'I verified the entire removed group.'}
            </label>
            <button className="primary">Confirm {event.direction}</button>
          </>
        )}
      </form>
      {open && (
        <div className="actions">
          <button className="secondary" onClick={() => inspect(event)}>
            Verify restored inventory
          </button>
          <button
            className="danger"
            onClick={() => {
              if (
                window.confirm(
                  'Is this an invalid detection? Dismissal leaves the section on hold and does not close loans.',
                )
              )
                run(
                  () =>
                    api.resolveEvent(event.weightEventId, { action: 'dismiss', reason: 'invalid_detection' }),
                  'Detection dismissed. Obtain a fresh reading and reconcile.',
                );
            }}
          >
            Dismiss invalid detection
          </button>
        </div>
      )}
    </>
  );
}

export function Corrections({ id, state, run, inspect }) {
  const [filter, setFilter] = useState('open');
  const [detail, setDetail] = useState(null);
  const [held, setHeld] = useState('');
  const [selectedLoan, setSelectedLoan] = useState(null);
  const [dates, setDates] = useState({ from: '', to: '' });
  const page = usePage(
    api.eventPage,
    {
      sectionId: id,
      resolutionStatus: filter,
      from: dates.from ? new Date(dates.from).toISOString() : undefined,
      to: dates.to ? new Date(dates.to).toISOString() : undefined,
    },
    state.revision,
    state.invalidation,
  );
  const events = page.items.map((item) => ({ ...item, id: item.weightEventId, kind: item.resolutionStatus }));
  const copies = state.books.filter(
    (book) =>
      book.location?.section_id === id && ['borrowed', 'awaiting_borrower_name'].includes(book.status),
  );
  const loan =
    detail &&
    copies.some((copy) => copy.copy_id === selectedLoan?.copy_id && copy.status === selectedLoan.lifecycle)
      ? selectedLoan
      : null;
  function reset() {
    setDetail(null);
    setHeld('');
    setSelectedLoan(null);
  }
  const current =
    !loan &&
    events.find((item) => item.id === detail?.weightEventId && item.kind === detail.resolutionStatus);
  return (
    <>
      <h3>Weight events · {events.length}</h3>
      <div className="actions">
        <label>
          Status
          <select
            value={filter}
            onChange={(e) => {
              reset();
              setFilter(e.target.value);
            }}
          >
            {[
              'open',
              'all',
              'awaiting_candidate_selection',
              'awaiting_admin_resolution',
              'unmatched',
              'resolved',
              'dismissed',
            ].map((value) => (
              <option key={value} value={value}>
                {value.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
        </label>
        {['from', 'to'].map((key) => (
          <label key={key}>
            {key === 'from' ? 'From' : 'Before'} (local)
            <input
              type="datetime-local"
              value={dates[key]}
              onChange={(e) => {
                reset();
                setDates({ ...dates, [key]: e.target.value });
              }}
            />
          </label>
        ))}
      </div>
      {page.controls}
      {events.map((item) => (
        <button
          type="button"
          className="secondary event-row"
          key={item.id}
          onClick={() => {
            reset();
            run(async () => setDetail(await api.eventDetail(item.id)), '');
          }}
        >
          {item.detectedAt} · {item.direction} · {item.deltaWeightGrams} g · {item.kind.replaceAll('_', ' ')}
        </button>
      ))}
      {current && (
        <EventDecision
          key={detail.weightEventId}
          event={detail}
          inspect={inspect}
          run={(action, message) => run(action, message, true)}
        />
      )}
      <h3>Correct an erroneous loan</h3>
      <p>Use normal physical return processing for legitimate loans.</p>
      <label>
        Open loans in this section
        <select
          value={loan?.copy_id ?? ''}
          onChange={(e) => {
            const copy = copies.find((item) => item.copy_id === e.target.value);
            reset();
            if (copy)
              run(async () => {
                const result = await api.historyPage({ copyId: copy.copy_id, limit: 1 });
                const item = result.items[0];
                if (!item || item.lifecycleStatus !== copy.status)
                  throw new Error('Loan changed. Refresh inventory.');
                const next = {
                  id: item.borrowingId,
                  copy_id: item.copyId,
                  title: item.book.title,
                  lifecycle: item.lifecycleStatus,
                  eventId: item.weightEventId,
                };
                const source = await api.eventDetail(next.eventId);
                if (
                  source.sectionId !== id ||
                  source.resolutionStatus !== 'resolved' ||
                  !source.confirmedCopyIds.includes(next.copy_id)
                )
                  throw new Error('The original removal does not match this assignment.');
                setDetail(source);
                setSelectedLoan(next);
              }, '');
          }}
        >
          <option value="">Choose a loan ({copies.length})</option>
          {copies.map((item) => (
            <option key={item.copy_id} value={item.copy_id}>
              {item.title} · {item.copy_id}
            </option>
          ))}
        </select>
      </label>
      {loan && detail && (
        <>
          {!current && <Evidence event={detail} />}
          <p>
            Restore copy {loan.copy_id} after placing the section on hold. Wait for a new stable reading
            before checking inventory.
          </p>
          <div className="actions">
            <button
              className="secondary"
              onClick={() =>
                run(async () => {
                  await api.configureSection(id, { requiresReconciliation: true });
                  setHeld(loan.id);
                }, 'Section held. Restore the target copy and obtain a fresh reading.')
              }
            >
              1. Place correction hold
            </button>
            <button
              className="secondary"
              disabled={held !== loan.id}
              onClick={() => inspect({ ...loan, kind: 'loan', sectionId: id })}
            >
              2. Check restored copies
            </button>
          </div>
        </>
      )}
    </>
  );
}
