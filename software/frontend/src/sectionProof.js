export function capacityValue(input) {
  if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,3})?$/.test(input) || Number(input) <= 0)
    throw new Error('Enter a positive capacity up to 999999999.999 g, with at most three decimal places.');
  return Number(input);
}

export async function reconciliationProof(preview, verifiedIds) {
  if (!preview.eligible || !preview.snapshotToken || !preview.reading?.readingId)
    throw new Error('Refresh the preview and resolve blockers first.');
  return {
    ...(await physicalSet(preview, verifiedIds)),
    reviewedReadingIds: preview.readingsToReview.map((item) => item.readingId),
    snapshotToken: preview.snapshotToken,
  };
}

async function physicalSet(preview, verifiedIds, restoredId) {
  const ids = verifiedIds.map((id) => id.toLowerCase()).sort();
  const expected = preview.inventory
    .filter((item) => item.status === 'available' || item.copyId === restoredId)
    .map((item) => item.copyId.toLowerCase())
    .sort();
  if (new Set(ids).size !== ids.length || JSON.stringify(ids) !== JSON.stringify(expected))
    throw new Error('The physical set differs from expected inventory. Check each copy.');
  const proof = {
    readingId: preview.reading.readingId,
    physicalInventoryConfirmed: true,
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

export function selectableGroup(event, group) {
  return (
    group?.length > 0 &&
    group.length <= 24 &&
    new Set(group.map((copy) => copy.copyId)).size === group.length &&
    (event.direction === 'removal'
      ? event.resolutionStatus === 'awaiting_candidate_selection'
      : event.direction === 'return' &&
        event.resolutionStatus === 'awaiting_admin_resolution' &&
        group.every((copy) => copy.originalSectionId === event.sectionId))
  );
}

export function selectionDecision(event, index, confirmed) {
  const group = event.candidateCombinations[index];
  if (!selectableGroup(event, group)) throw new Error('Choose a complete eligible group.');
  const copyIds = group.map((item) => item.copyId);
  if (event.direction === 'removal') return { action: 'select_removal', copyIds };
  if (!confirmed) throw new Error('Verify the physical return first.');
  return { action: 'select_return', copyIds, physicalReturnConfirmed: true };
}

export function correctionBlockers(p, target) {
  const loan = target.kind === 'loan';
  const blockers = p.blockingReasons.filter((code) =>
    loan ? code !== 'WEIGHT_MISMATCH' : !['SECTION_NOT_ON_HOLD', 'UNRESOLVED_WEIGHT_EVENT'].includes(code),
  );
  if (!p.reading?.stable || p.reading.processingStatus !== 'queued')
    blockers.push('Fresh stable reading required');
  if (loan) {
    if (
      !p.requiresReconciliation ||
      !p.inventory.some(
        (item) =>
          item.copyId === target.copy_id &&
          item.openBorrowingId === target.id &&
          ['borrowed', 'awaiting_borrower_name'].includes(item.status),
      )
    )
      blockers.push('Check the section hold and open loan');
  } else {
    const open = p.weightEvents.filter((item) => !['resolved', 'dismissed'].includes(item.resolutionStatus));
    if (
      open.length !== 1 ||
      open[0].weightEventId !== target.weightEventId ||
      (target.resolutionStatus === 'awaiting_candidate_selection' && p.inventoryConfirmationMode !== 'digest')
    )
      blockers.push('Resolve other events or choose an offered group');
  }
  return blockers;
}

export async function correctionProof(p, ids, target) {
  if (target.sectionId !== p.sectionId || correctionBlockers(p, target).length)
    throw new Error('Review the latest section evidence first.');
  if (target.kind === 'loan')
    return { reason: 'incorrect_borrowing', ...(await physicalSet(p, ids, target.copy_id)) };
  return { action: 'confirm_restored_inventory', ...(await physicalSet(p, ids)) };
}
