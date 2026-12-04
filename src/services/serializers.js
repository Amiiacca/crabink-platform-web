/**
 * Shared response serializers ensuring every payload strictly conforms to
 * the `additionalProperties: false` schemas in docs/openapi.json.
 */

export function toIso(value) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function serializeUser(row) {
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    displayName: row.display_name ?? row.displayName,
    role: row.role,
    isActive: Boolean(row.is_active ?? row.isActive),
    createdAt: toIso(row.created_at ?? row.createdAt),
    updatedAt: toIso(row.updated_at ?? row.updatedAt),
  };
}

export function serializeTier(row) {
  return {
    id: row.id,
    artistId: row.artist_id,
    title: row.title,
    description: row.description,
    mediumSummary: row.medium_summary,
    basePriceCents: Number(row.base_price_cents),
    estimatedTurnaroundDays: Number(row.estimated_turnaround_days),
    updateIntervalDays: Number(row.update_interval_days),
    maxRevisions: Number(row.max_revisions),
    isActive: Boolean(row.is_active),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function serializePortfolioSample(sample) {
  const out = {
    title: sample.title,
    description: sample.description ?? '',
    imageUrl: sample.imageUrl,
    thumbnailUrl: sample.thumbnailUrl ?? null,
    medium: sample.medium,
    tags: Array.isArray(sample.tags) ? sample.tags : [],
    isFeatured: Boolean(sample.isFeatured),
    isNsfw: Boolean(sample.isNsfw),
    displayOrder: Number(sample.displayOrder ?? 0),
  };
  if (sample._id !== undefined && sample._id !== null) {
    out._id = String(sample._id);
  }
  if (sample.createdYear !== undefined && sample.createdYear !== null) {
    out.createdYear = Number(sample.createdYear);
  }
  if (sample.dimensions && typeof sample.dimensions === 'object') {
    const dim = {};
    if (sample.dimensions.width !== undefined) dim.width = Number(sample.dimensions.width);
    if (sample.dimensions.height !== undefined) dim.height = Number(sample.dimensions.height);
    if (sample.dimensions.unit !== undefined) dim.unit = sample.dimensions.unit;
    if (Object.keys(dim).length > 0) out.dimensions = dim;
  }
  return out;
}

function serializeStyleNotes(notes) {
  const src = notes && typeof notes === 'object' ? notes : {};
  return {
    summary: src.summary ?? '',
    willDraw: Array.isArray(src.willDraw) ? src.willDraw : [],
    wontDraw: Array.isArray(src.wontDraw) ? src.wontDraw : [],
    workflowHighlights: src.workflowHighlights ?? '',
    toolsUsed: Array.isArray(src.toolsUsed) ? src.toolsUsed : [],
  };
}

function serializeIntakeField(field) {
  const out = {
    fieldKey: field.fieldKey,
    label: field.label,
    fieldType: field.fieldType,
    required: Boolean(field.required),
    placeholder: field.placeholder ?? '',
    helpText: field.helpText ?? '',
    options: Array.isArray(field.options) ? field.options : [],
  };
  if (field.maxLength !== undefined && field.maxLength !== null) {
    out.maxLength = Number(field.maxLength);
  }
  return out;
}

export function serializeShowcase(doc) {
  if (!doc) return null;
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const out = {
    postgresUserId: plain.postgresUserId,
    mediums: Array.isArray(plain.mediums) ? plain.mediums : [],
    tags: Array.isArray(plain.tags) ? plain.tags : [],
    styleNotes: serializeStyleNotes(plain.styleNotes),
    portfolioSamples: Array.isArray(plain.portfolioSamples)
      ? plain.portfolioSamples.map(serializePortfolioSample)
      : [],
    customIntakeFields: Array.isArray(plain.customIntakeFields)
      ? plain.customIntakeFields.map(serializeIntakeField)
      : [],
    socialLinks: Array.isArray(plain.socialLinks)
      ? plain.socialLinks.map((l) => ({ platform: l.platform, url: l.url }))
      : [],
  };
  if (plain._id !== undefined && plain._id !== null) {
    out._id = String(plain._id);
  }
  if (plain.createdAt) out.createdAt = toIso(plain.createdAt);
  if (plain.updatedAt) out.updatedAt = toIso(plain.updatedAt);
  return out;
}

/**
 * Auto-close: availability is derived, never stored. Open orders count toward
 * the limit, so the artist closes at the limit and reopens as soon as one is
 * completed or cancelled. Mirrors the SQL used by listArtists / createOrder.
 */
export function artistAvailability(row) {
  const cap = row.commission_cap === null || row.commission_cap === undefined ? null : Number(row.commission_cap);
  const open = Number(row.open_commissions_count ?? 0);
  return {
    commissionCap: cap,
    openCommissionsCount: open,
    openForCommissions: Boolean(row.accepting_commissions) && (cap === null || open < cap),
  };
}

export function serializeArtistSummary(row, showcase) {
  return {
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio,
    acceptingCommissions: Boolean(row.accepting_commissions),
    defaultUpdateDays: Number(row.default_update_days),
    gracePeriodDays: Number(row.grace_period_days),
    completedOrdersCount: Number(row.completed_orders_count),
    portfolioDocId: row.portfolio_doc_id ?? null,
    ...artistAvailability(row),
    mediums: Array.isArray(showcase?.mediums) ? showcase.mediums : [],
    tags: Array.isArray(showcase?.tags) ? showcase.tags : [],
    startingPriceCents:
      row.starting_price_cents !== null && row.starting_price_cents !== undefined
        ? Number(row.starting_price_cents)
        : null,
  };
}

export function serializeArtistDetail(row, showcase, tiers) {
  return {
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio,
    acceptingCommissions: Boolean(row.accepting_commissions),
    defaultUpdateDays: Number(row.default_update_days),
    gracePeriodDays: Number(row.grace_period_days),
    completedOrdersCount: Number(row.completed_orders_count),
    portfolioDocId: row.portfolio_doc_id ?? null,
    ...artistAvailability(row),
    showcase: serializeShowcase(showcase),
    tiers: tiers.map(serializeTier),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function serializeOrder(row) {
  return {
    id: row.id,
    clientId: row.client_id,
    artistId: row.artist_id,
    tierId: row.tier_id,
    briefSummary: row.brief_summary,
    agreedPriceCents: Number(row.agreed_price_cents),
    depositAmountCents: Number(row.deposit_amount_cents),
    finalAmountCents: Number(row.final_amount_cents),
    estimatedTurnaroundDays: Number(row.estimated_turnaround_days),
    updateIntervalDays: Number(row.update_interval_days),
    maxRevisionsAllowed: Number(row.max_revisions_allowed),
    status: row.status,
    depositPaid: Boolean(row.deposit_paid),
    depositPaidAt: toIso(row.deposit_paid_at),
    finalPaid: Boolean(row.final_paid),
    finalPaidAt: toIso(row.final_paid_at),
    sketchApproved: Boolean(row.sketch_approved),
    sketchApprovedAt: toIso(row.sketch_approved_at),
    revisionsUsed: Number(row.revisions_used),
    nextUpdateDueAt: toIso(row.next_update_due_at),
    targetCompletionAt: toIso(row.target_completion_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

/** Public identity of an order participant (never the email). */
function serializeParty(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    hasArtistProfile: Boolean(row.has_artist_profile),
  };
}

/**
 * Adds `parties` to serialized orders from rows of ORDER_PARTIES_SQL. An order
 * whose party row is missing is returned unchanged (parties is optional).
 */
export function withParties(orders, partyRows) {
  const byId = new Map(partyRows.map((r) => [r.id, serializeParty(r)]));
  return orders.map((o) => {
    const client = byId.get(o.clientId);
    const artist = byId.get(o.artistId);
    return client && artist ? { ...o, parties: { client, artist } } : o;
  });
}

export function serializeOrderUpdate(row) {
  return {
    id: row.id,
    orderId: row.order_id,
    authorId: row.author_id,
    updateType: row.update_type,
    notes: row.notes,
    previewAssetUrl: row.preview_asset_url ?? null,
    referenceImages: Array.isArray(row.reference_images) ? row.reference_images : [],
    createdAt: toIso(row.created_at),
  };
}

/**
 * Gate `finalAssetKey`, `finalAssetUrl`, `finalFile` and `finalFileSha256`
 * strictly on a COMPLETED order with `finalPaid === true`, unless the viewer is
 * the owning artist. Fails closed: a missing `orderStatus` never unlocks.
 */
export function serializeDeliverable(row, { finalPaid, orderStatus, viewerRole }) {
  const unlocked = finalPaid === true && orderStatus === 'COMPLETED';
  const canSeeFinal = unlocked || viewerRole === 'artist';
  return {
    id: row.id,
    orderId: row.order_id,
    uploadedByArtistId: row.uploaded_by_artist_id,
    watermarkPreviewUrl: row.watermark_preview_url,
    unlocked,
    finalAssetKey: canSeeFinal ? row.final_asset_key : null,
    finalFileSha256: canSeeFinal ? (row.final_file_sha256 ?? null) : null,
    finalAssetUrl: canSeeFinal ? (row.final_asset_url ?? null) : null,
    finalFile: canSeeFinal && row.final_file ? {
      mimeType: row.final_file.mimeType,
      byteSize: Number(row.final_file.byteSize),
      width: Number(row.final_file.width),
      height: Number(row.final_file.height),
    } : null,
    releasedAt: toIso(row.released_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function serializeDispute(row) {
  return {
    id: row.id,
    orderId: row.order_id,
    openedByUserId: row.opened_by_user_id,
    reasonCode: row.reason_code,
    details: row.details,
    resolutionStatus: row.resolution_status,
    resolutionNotes: row.resolution_notes ?? null,
    resolvedByAdminId: row.resolved_by_admin_id ?? null,
    resolvedAt: toIso(row.resolved_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function buildPagination(page, limit, totalItems) {
  const total = Number(totalItems);
  return {
    page,
    limit,
    totalItems: total,
    totalPages: total === 0 ? 0 : Math.ceil(total / limit),
  };
}
