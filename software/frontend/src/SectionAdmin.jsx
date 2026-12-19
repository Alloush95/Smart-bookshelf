import { useState } from 'react';
import { api } from './api.js';
import { locationLabel, sectionLocation } from './bookshelf.js';
import { capacityValue, reconciliationProof } from './sectionProof.js';

export function SectionAdmin({ state }) {
  const [selected, setSelected] = useState('');
  const id = state.sections.find((section) => section.id === selected)?.id ?? state.sections[0]?.id;
  if (!id) return null;
  return (
    <section className="card section-admin">
      <h2>Section maintenance</h2>
      <label className="field">
        Section
        <select value={id} onChange={(event) => setSelected(event.target.value)}>
          {state.sections.map((section) => (
            <option key={section.id} value={section.id}>
              {locationLabel(sectionLocation(state, section))}
            </option>
          ))}
        </select>
      </label>
      <Maintenance key={id} id={id} state={state} />
    </section>
  );
}

function Maintenance({ id, state }) {
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function run(action, message) {
    if (busy) return;
    setBusy(true);
    setPreview(null);
    setNotice('');
    try {
      await action();
      setNotice(message);
    } catch (error) {
      setNotice(error.message + ' Refresh before retrying.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <p role="status">{notice}</p>
      <fieldset disabled={busy}>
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
                  run(() => api.saveDevice(device?.device_id, payload), 'Device saved.');
                }}
              >
                <label className="field">
                  Hardware address (non-secret)
                  <input required maxLength={128} name="address" defaultValue={device?.address} />
                </label>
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
                      onClick={() => run(() => api.pulse(id), '10-second pulse requested. Check the LED.')}
                    >
                      Test LED
                    </button>
                  )}
                  {device && (
                    <button
                      type="button"
                      className="danger"
                      onClick={() => {
                        if (window.confirm('Retire this device assignment? This may require reconciliation.'))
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
      </fieldset>
      {preview && <Review preview={preview} state={state} run={run} />}
    </>
  );
}

function Readings({ items }) {
  return (
    <ul>
      {items.map((item) => (
        <li key={item.readingId}>
          {item.readingId} · {item.weightGrams} g · {item.measuredAt} · {item.processingStatus}
        </li>
      ))}
    </ul>
  );
}

function Review({ preview: p, state, run }) {
  const history = p.historicalReview;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const ids = new FormData(event.currentTarget).getAll('present');
        run(
          async () => api.reconcile(p.sectionId, await reconciliationProof(p, ids)),
          'Inventory verified. Refresh to see the new baseline.',
        );
      }}
    >
      <h3>
        {p.requiresReconciliation ? 'On hold' : 'No hold'} · {p.sensor?.status ?? 'No sensor'}
      </h3>
      <p>
        Configured {p.capacity?.maxWeightGrams ?? '—'} g · Reserved {p.capacity?.reservedWeightGrams ?? '—'} g
        · Remaining {p.capacity?.remainingWeightGrams ?? '—'} g
      </p>
      <p>
        Measured {p.reading?.weightGrams ?? '—'} g · Expected {p.expectedWeightGrams ?? '—'} g · Difference{' '}
        {p.differenceGrams ?? '—'} g
      </p>
      <p>{p.blockingReasons.join(' · ')}</p>
      {history && (
        <>
          <h3>Historical readings</h3>
          <Readings items={history.readings} />
          <button
            className="secondary"
            type="button"
            onClick={() => {
              if (window.confirm('I reviewed every historical reading above. Mark this batch as ignored?'))
                run(
                  () =>
                    api.reconcile(p.sectionId, {
                      operation: 'review_history',
                      snapshotToken: history.snapshotToken,
                      reviewedReadingIds: history.readings.map((item) => item.readingId),
                    }),
                  'Batch reviewed. Refresh the preview.',
                );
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
          {item.direction} · {item.resolutionStatus} · {item.weightEventId} · {item.detectedAt}
        </p>
      ))}
      <h3>Check each physically present copy</h3>
      {p.inventory.map((item) => (
        <label key={item.copyId}>
          <input type="checkbox" name="present" value={item.copyId} />{' '}
          {state.books.find((book) => book.copy_id === item.copyId)?.title} · {item.copyId} ·{' '}
          {item.registeredWeight} g · {item.status}
        </label>
      ))}
      <label>
        <input type="checkbox" required /> I verified the complete physical set and reviewed all readings and
        events.
      </label>
      <button className="primary" disabled={!p.eligible}>
        Confirm reconciliation
      </button>
    </form>
  );
}
