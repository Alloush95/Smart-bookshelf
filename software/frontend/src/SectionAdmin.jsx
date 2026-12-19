import { evidenceKey } from './contract.js';
import { useEffect, useState } from 'react';
import { api } from './api.js';
import { locationLabel, sectionLocation } from './bookshelf.js';
import { Corrections } from './Corrections.jsx';
import { capacityValue, reconciliationProof, correctionBlockers, correctionProof } from './sectionProof.js';

export function SectionAdmin({ state }) {
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState('');
  const id = state.sections.find((section) => section.id === selected)?.id ?? state.sections[0]?.id;
  if (!id) return null;
  return (
    <section className="card section-admin">
      <h2>Section maintenance</h2>
      <label className="field">
        Section
        <select disabled={busy} value={id} onChange={(event) => setSelected(event.target.value)}>
          {state.sections.map((section) => (
            <option key={section.id} value={section.id}>
              {locationLabel(sectionLocation(state, section))}
            </option>
          ))}
        </select>
      </label>
      <Maintenance busy={busy} setBusy={setBusy} key={id} id={id} state={state} />
    </section>
  );
}

function Maintenance({ id, state, busy, setBusy }) {
  const [preview, setPreview] = useState(null);

  const [mode, setMode] = useState('review');
  const [target, setTarget] = useState(null);
  const [revision, setRevision] = useState(0);
  function inspect(subject) {
    run(async () => {
      const next = await api.preview(id);
      setTarget(subject);
      setPreview(next);
    }, 'Check the physical inventory against this snapshot.');
  }

  const [retry, setRetry] = useState(null);
  const [notice, setNotice] = useState('');
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api
      .sectionStatus(id, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted && result) {
          setStatus(result);
          setStatusError('');
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setStatus(null);
          setStatusError(error.message);
        }
      });
    return () => controller.abort();
  }, [id, state.revision, state.invalidation]);
  useEffect(() => {
    if (!preview || busy) return;
    let active = true;
    let timer;
    async function check() {
      try {
        const next = await api.preview(id);
        if (!active) return;
        if (evidenceKey(next) !== evidenceKey(preview)) {
          setPreview(next);
          setNotice('Section data changed. Review the new evidence and confirm each copy again.');
          return;
        }
        timer = setTimeout(check, 5000);
      } catch (error) {
        if (active) {
          setPreview(null);
          setNotice(error.message + ' Refresh evidence before continuing.');
        }
      }
    }
    check();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id, preview, busy, state.revision, state.invalidation]);

  async function run(action, message, resetReview = false) {
    if (busy) return;
    setBusy(true);
    setPreview(null);
    setNotice('');
    try {
      await action();
      setNotice(message);
      if (resetReview) setRetry(null);
      if (resetReview) setRevision((value) => value + 1);
    } catch (error) {
      if (error.retryDecision) setRetry({ action: error.retryDecision, message });
      setNotice(error.message + ' Refresh before retrying.');
      if (error.status === 409 || !error.status) setRevision((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="actions">
        {Object.entries({
          review: 'Events & loan corrections',
          setup: 'Capacity & devices',
          verify: 'Reconciliation',
        }).map(([key, title]) => (
          <button
            key={key}
            className={mode === key ? 'primary' : 'secondary'}
            aria-pressed={mode === key}
            disabled={busy}
            onClick={() => {
              setMode(key);
              setPreview(null);
              setTarget(null);
              setNotice('');
              setRevision((value) => value + 1);
            }}
          >
            {title}
          </button>
        ))}
      </div>
      {statusError && <p role="alert">{statusError}</p>}
      {status && !preview && (
        <div className="section-summary">
          <strong>{status.requiresReconciliation ? 'On hold' : 'No hold'}</strong>
          <Capacity capacity={status.capacity} />
        </div>
      )}
      <p role="status">{notice}</p>
      {retry && (
        <div role="alert" className="warnbox">
          The previous decision may already have been saved. Check the latest records before repeating it.
          <button
            className="secondary"
            disabled={busy}
            onClick={() => {
              if (window.confirm('Send the identical decision with the original evidence?')) {
                setRetry(null);
                run(retry.action, retry.message, true);
              }
            }}
          >
            Repeat previous decision
          </button>
          <button className="secondary" onClick={() => setRetry(null)}>
            Discard retry
          </button>
        </div>
      )}
      {mode === 'review' && !preview && (
        <fieldset disabled={busy || Boolean(state.adminError || state.error)}>
          <legend>Review this section</legend>
          <Corrections key={revision} id={id} state={state} run={run} inspect={inspect} />
        </fieldset>
      )}
      {mode !== 'review' && (
        <>
          <fieldset disabled={busy}>
            {mode === 'setup' && (
              <>
                <legend>Capacity and devices</legend>
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    const value = new FormData(event.currentTarget).get('grams');
                    run(
                      () => api.configureSection(id, { maxWeightGrams: capacityValue(value) }),
                      'Capacity saved. Check whether reconciliation is required.',
                    );
                  }}
                >
                  <label className="field">
                    Maximum load (g)
                    <input
                      name="grams"
                      inputMode="decimal"
                      required
                      placeholder="Use the rated capacity of this shelf"
                    />
                  </label>
                  <button className="secondary">Save capacity</button>
                </form>
                {['weight_sensor', 'led'].map((type) => {
                  const device = state.devices.find((item) => item.section_id === id && item.type === type);
                  return (
                    <details key={type + (device?.device_id ?? '')}>
                      <summary>
                        {type === 'led' ? 'LED' : 'Weight sensor'} · {device?.status ?? 'not assigned'}
                      </summary>
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          const fields = new FormData(event.currentTarget);
                          const payload = { hardwareAddress: fields.get('address').trim() };
                          if (type === 'weight_sensor') payload.sensorId = fields.get('sensor').trim();
                          if (!device) Object.assign(payload, { type, sectionId: id });
                          else if (fields.get('destination') !== id) {
                            if (
                              !window.confirm(
                                'Move this device to the selected section? Reconciliation may be required.',
                              )
                            )
                              return;
                            payload.sectionId = fields.get('destination');
                          }
                          if (device) {
                            if (device.address === payload.hardwareAddress) delete payload.hardwareAddress;
                            if (device.sensorId === payload.sensorId) delete payload.sensorId;
                            if (!Object.keys(payload).length) return;
                          }
                          run(() => api.saveDevice(device?.device_id, payload), 'Device saved.');
                        }}
                      >
                        <label className="field">
                          Hardware address (non-secret)
                          <input required name="address" defaultValue={device?.address} />
                        </label>
                        {device && (
                          <label>
                            Assigned section
                            <select
                              key={JSON.stringify(state.sections.map((section) => section.id))}
                              name="destination"
                              defaultValue={id}
                            >
                              {state.sections.map((section) => (
                                <option key={section.id} value={section.id}>
                                  {locationLabel(sectionLocation(state, section))}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                        {type === 'weight_sensor' && (
                          <label className="field">
                            Sensor ID
                            <input name="sensor" required maxLength={128} defaultValue={device?.sensorId} />
                          </label>
                        )}
                        <div className="actions">
                          <button className="secondary">{device ? 'Update' : 'Register'} device</button>
                          {device && type === 'led' && (
                            <button
                              type="button"
                              className="secondary"
                              onClick={() =>
                                run(() => api.pulse(id), '10-second pulse requested. Check the LED.')
                              }
                            >
                              Test LED
                            </button>
                          )}
                          {device && (
                            <button
                              type="button"
                              className="danger"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    'Retire this device assignment? This may require reconciliation.',
                                  )
                                )
                                  run(() => api.retireDevice(device.device_id), 'Device retired.');
                              }}
                            >
                              Retire
                            </button>
                          )}
                        </div>
                      </form>
                    </details>
                  );
                })}
                <details>
                  <summary>Retired devices in this section</summary>
                  {state.retiredDevices
                    .filter((item) => item.sectionId === id)
                    .map((item) => (
                      <p key={item.deviceId}>
                        {item.type} · {item.hardwareAddress} · {item.deviceId} · {item.retiredAt}
                      </p>
                    ))}
                  {!state.retiredDevices.some((item) => item.sectionId === id) && <p>No retired devices.</p>}
                </details>
              </>
            )}
            {mode === 'verify' && (
              <div className="actions">
                <button
                  className="secondary"
                  onClick={() =>
                    run(async () => setPreview(await api.preview(id)), 'Review the latest snapshot below.')
                  }
                >
                  Refresh preview
                </button>
                <button
                  className="danger"
                  onClick={() => {
                    if (window.confirm('Place this section on hold until physical verification?'))
                      run(
                        () => api.configureSection(id, { requiresReconciliation: true }),
                        'Section held. Obtain a fresh reading and refresh the preview.',
                      );
                  }}
                >
                  Place on hold
                </button>
              </div>
            )}
          </fieldset>
        </>
      )}
      {preview && (
        <Review key={evidenceKey(preview)} preview={preview} target={target} state={state} run={run} />
      )}
      {preview && target && (
        <div className="actions">
          <button className="secondary" onClick={() => inspect(target)}>
            Refresh evidence
          </button>
          <button
            className="secondary"
            onClick={() => {
              setPreview(null);
              setNotice('');
            }}
          >
            Back to events
          </button>
        </div>
      )}
    </>
  );
}

function Readings({ items }) {
  return (
    <ul>
      {items.map((item) => (
        <li key={item.readingId}>
          Reading {item.readingId} · {item.weightGrams} g · {item.stable ? 'stable' : 'unstable'} ·{' '}
          {item.processingStatus}
          <br />
          Section {item.sectionId} · Sensor {item.sensorId} · Device {item.deviceId} · Sequence{' '}
          {item.sequence}
          <br />
          Measured {item.measuredAt} · Received {item.receivedAt}
        </li>
      ))}
    </ul>
  );
}

function Review({ preview: p, state, run, target }) {
  const blockers = target ? correctionBlockers(p, target) : p.blockingReasons;
  const loan = target?.kind === 'loan';
  const history = p.historicalReview;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const ids = new FormData(event.currentTarget).getAll('present');
        if (target) {
          if (
            !window.confirm(
              loan
                ? 'Cancel this erroneous loan? The history and hold will remain.'
                : 'Confirm restored inventory and dismiss this detection? The section will remain on hold.',
            )
          )
            return;
          run(
            async () => {
              const proof = await correctionProof(p, ids, target);
              await api.verifyPreview(p);
              return loan
                ? api.cancelBorrowing(target.id, proof)
                : api.resolveEvent(target.weightEventId, proof);
            },
            (loan ? 'Loan cancelled.' : 'Restoration confirmed.') +
              ' Obtain a new stable reading and open Reconciliation.',
            true,
          );
          return;
        }
        run(async () => {
          const proof = await reconciliationProof(p, ids);
          await api.verifyPreview(p);
          await api.reconcile(p.sectionId, proof);
        }, 'Inventory verified. Refresh to see the new baseline.');
      }}
    >
      <h3>
        {p.requiresReconciliation ? 'On hold' : 'No hold'} · {p.sensor?.status ?? 'No sensor'}
      </h3>
      <Capacity capacity={p.capacity} />
      <p>
        Section {p.sectionId} · Sensor {p.sensor?.sensorId ?? '—'} · Device {p.sensor?.deviceId ?? '—'}
      </p>
      <p>
        Baseline {p.baseline?.weightGrams ?? '—'} g · Reading {p.baseline?.readingId ?? '—'} · Verified{' '}
        {p.baseline?.verifiedAt ?? 'unverified'}
      </p>
      <p>
        {p.assignedCopyCount} assigned · {p.expectedPresentCopyCount} expected present · Verification by{' '}
        {p.inventoryConfirmationMode}
      </p>
      <p>
        Candidate reading {p.reading?.weightGrams ?? '—'} g · Expected {p.expectedWeightGrams ?? '—'} g ·
        Difference {p.differenceGrams ?? '—'} g
      </p>
      {target && (
        <p>
          {loan
            ? 'Correct loan for ' +
              target.title +
              ' · Include restored copy ' +
              target.copy_id +
              '. A weight mismatch may be expected.'
            : 'Restored inventory for event ' + target.weightEventId}
        </p>
      )}
      <p>{blockers.join(' · ')}</p>
      {!target && history && (
        <>
          <h3>Historical readings</h3>
          <Readings items={history.readings} />
          <button
            className="secondary"
            type="button"
            onClick={() => {
              if (window.confirm('I reviewed every historical reading above. Mark this batch as ignored?'))
                run(async () => {
                  await api.verifyPreview(p);
                  await api.reconcile(p.sectionId, {
                    operation: 'review_history',
                    snapshotToken: history.snapshotToken,
                    reviewedReadingIds: history.readings.map((item) => item.readingId),
                  });
                }, 'Batch reviewed. Refresh the preview.');
            }}
          >
            Review historical batch
          </button>
        </>
      )}
      {p.reading && <Readings items={[p.reading]} />}
      <Readings items={p.readingsToReview} />
      {p.weightEvents.map((item) => (
        <p key={item.weightEventId}>
          {item.direction} · {item.resolutionStatus} · {item.weightEventId} · Reading {item.readingId} ·
          Detected {item.detectedAt} · Resolved {item.resolvedAt ?? '—'}
        </p>
      ))}
      <h3>Check each physically present copy</h3>
      {p.inventory.map((item) => (
        <label key={item.copyId}>
          <input type="checkbox" name="present" value={item.copyId} />{' '}
          {state.books.find((book) => book.copy_id === item.copyId)?.title} · {item.copyId} ·{' '}
          {item.registeredWeight} g · {item.status}{' '}
          {item.openBorrowingId && ' · Loan ' + item.openBorrowingId}
        </label>
      ))}
      <label>
        <input type="checkbox" required /> I verified the complete physical set and reviewed all readings and
        events.
      </label>
      <button
        className="primary"
        disabled={Boolean(state.error || state.adminError) || (target ? blockers.length > 0 : !p.eligible)}
      >
        {target ? (loan ? 'Cancel erroneous loan' : 'Confirm restored inventory') : 'Confirm reconciliation'}
      </button>
    </form>
  );
}

function Capacity({ capacity: c }) {
  if (!c) return <p>Capacity unavailable</p>;
  return (
    <>
      <p>
        Configured {c.maxWeightGrams ?? '—'} g · Effective {c.effectiveMaxWeightGrams ?? '—'} g ·{' '}
        {c.source.replaceAll('_', ' ')}
      </p>
      <p>
        Reserved {c.reservedWeightGrams ?? '—'} g · Remaining {c.remainingWeightGrams ?? '—'} g
      </p>
      <p>
        Measured {c.currentMeasuredWeightGrams ?? '—'} g ·{' '}
        {c.weightMeasuredAt ? new Date(c.weightMeasuredAt).toLocaleString() : 'No measurement'}
      </p>
    </>
  );
}
