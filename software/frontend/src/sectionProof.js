export function capacityValue(input) {
  if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,3})?$/.test(input) || Number(input) <= 0)
    throw new Error('Enter a positive capacity up to 999999999.999 g, with at most three decimal places.');
  return Number(input);
}

export async function reconciliationProof(preview, verifiedIds) {
  if (!preview.eligible || !preview.snapshotToken || !preview.reading?.readingId)
    throw new Error('Refresh the preview and resolve blockers first.');
  const ids = verifiedIds.map((id) => id.toLowerCase()).sort();
  const expected = preview.inventory
    .filter((item) => item.status === 'available')
    .map((item) => item.copyId.toLowerCase())
    .sort();
  if (new Set(ids).size !== ids.length || JSON.stringify(ids) !== JSON.stringify(expected))
    throw new Error('The physical set differs from expected inventory. Check each copy.');
  const proof = {
    readingId: preview.reading.readingId,
    reviewedReadingIds: preview.readingsToReview.map((item) => item.readingId),
    physicalInventoryConfirmed: true,
    snapshotToken: preview.snapshotToken,
  };
  if (preview.inventoryConfirmationMode === 'ids') return { ...proof, presentCopyIds: ids };
  if (
    preview.inventoryConfirmationMode !== 'digest' ||
    !preview.inventorySnapshotToken ||
    !globalThis.crypto?.subtle
  )
    throw new Error('Inventory digest unavailable. Use HTTPS or localhost and reload.');
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ids.join('\n')));
  return {
    ...proof,
    inventorySnapshotToken: preview.inventorySnapshotToken,
    presentCopyCount: ids.length,
    presentCopyDigest: Array.from(new Uint8Array(bytes), (value) => value.toString(16).padStart(2, '0')).join(
      '',
    ),
  };
}
