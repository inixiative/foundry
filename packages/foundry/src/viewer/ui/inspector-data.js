/**
 * @atlas
 * @kind component
 * @partOf feature:flow, feature:viewer
 */
export function traceSpans(root) {
  if (!root) return [];
  return [root, ...(root.children || []).flatMap(traceSpans)];
}

export function traceInjection(trace) {
  const failure = trace?.root?.annotations?.failure;
  if (failure) return failure.injection;
  if (trace?.injection) return trace.injection;
  const spans = traceSpans(trace?.root);
  const execute = spans.filter((span) => span.kind === 'execute').at(-1);
  if (execute) return execute.annotations?.injection;
  // Older snapshots did not always record span kinds.
  return spans.find((span) => !span.kind && span.annotations?.injection)?.annotations.injection;
}

/** How a turn lost to a restart was settled (`recovery` on the message, from the journal). */
const RECOVERY_NOTICES = {
  completed:
    "Recovered after the restart: the native session's own record shows it finished. The next message resumes it.",
  interrupted:
    "Recovered after the restart: the native session's own record shows it stopped part-way. The next message resumes it.",
  continued: 'You continued past this turn; the next message resumes the native session.',
  retried: 'You sent this turn again.',
  pending: "Foundry couldn't tell from the native record how this turn ended.",
};

/** Shared labels for the conversation and historical failure inspector. */
export function failurePresentation(meta) {
  const native = meta?.nativeOutcome ?? meta?.native?.nativeOutcome;
  const nativeNotice =
    native === 'failed'
      ? 'Native failure observed; call capacity and cleanup are separate.'
      : native === 'completed'
        ? 'Native completion observed; call capacity and cleanup are separate.'
        : null;
  if (meta?.executionOutcome === 'completed' && meta?.persistence !== 'committed') {
    return {
      notices: [
        `Execution completed; result was not saved to local journal${meta.persistenceError ? `: ${meta.persistenceError}` : '.'}`,
        'Completed output and evidence are only in this tab. Do not replay completed work to repair storage.',
        nativeNotice ??
          'Native terminal acknowledgment unavailable; native outcome remains unknown.',
      ],
    };
  }
  if (!meta || !['failed', 'interrupted'].includes(meta.turnStatus)) return { notices: [] };
  const notices = [];
  if (meta.persistence === 'failed') {
    notices.push(
      `Failure was not saved to local journal${meta.persistenceError ? `: ${meta.persistenceError}` : '.'}`,
    );
  } else if (meta.persistence === 'committed') {
    notices.push(
      meta.turnStatus === 'interrupted'
        ? 'Interruption saved to local journal.'
        : 'Failure saved to local journal.',
    );
  } else {
    notices.push('Failure persistence unavailable; this evidence may be lost on reload.');
  }
  if (meta.inputEvidence === 'provider-boundary-recorded') {
    notices.push('Provider-boundary input recorded; delivery acknowledgment unavailable.');
  } else if (meta.inputEvidence === 'prepared-only') {
    notices.push(
      'Input prepared; provider boundary not recorded. Delivery acknowledgment unavailable.',
    );
  } else {
    notices.push(
      'Input unavailable: no executor snapshot is available. Delivery acknowledgment unavailable.',
    );
  }
  const recovered = RECOVERY_NOTICES[meta.recovery];
  notices.push(
    meta.neverSent
      ? 'Never sent: Foundry restarted while this turn was queued, so nothing reached the runtime. Safe to send again.'
      : (recovered ?? nativeNotice ?? 'Native outcome unknown; check before retrying.'),
  );
  const browserEvidence = meta.browserFailureEvidence;
  if (browserEvidence)
    notices.push(
      'Failure evidence only in this tab; these details were not saved to the server journal.',
    );
  return {
    notices,
    partialOutput: meta.partialOutput ?? browserEvidence?.partialOutput,
    browserEvidence,
  };
}

export function eventsForThread(events, threadId) {
  return threadId
    ? events.filter(
        (event) =>
          (event.threadId ?? (event.kind === 'session' ? event.event?.threadId : undefined)) ===
          threadId,
      )
    : events;
}

/**
 * What the memory selector prepared for one layer instance: which records it
 * chose and why, what it left out grouped by reason, the budget, the focus and
 * any conflicts. Returns null for layers whose sources do not select. Wording
 * never says "delivered": a snapshot describes prepared input, and whether the
 * layer was included in the artifact; it is not acknowledgment of what the
 * model retained.
 */
export function selectionSummary(layer) {
  const sources = layer?.selection?.sources;
  if (!Array.isArray(sources) || sources.length === 0) return null;
  const reports = sources.map((s) => s.report).filter(Boolean);
  const currentMessages = [
    ...new Set(
      reports.filter((r) => r.currentMessage).map((r) => selectionIdentity(r.currentMessage)),
    ),
  ];
  const exclusions = reports.flatMap((r) =>
    (r.omitted || [])
      .filter((o) => o.excludedFor)
      .map((o) => ({
        id: o.id,
        reason: o.reason,
        identity: selectionIdentity(o.excludedFor),
      })),
  );
  const selected = reports.flatMap((r) =>
    (r.selected || []).map((s) => ({ id: s.id, reason: s.reason, detail: selectedDetail(s) })),
  );
  const groups = new Map();
  for (const r of reports) {
    for (const o of r.omitted || []) {
      const g = groups.get(o.reason) || { reason: o.reason, count: 0, chars: 0, kinds: new Map() };
      const kind = o.kind || 'unknown';
      g.count += 1;
      g.chars += o.chars || 0;
      g.kinds.set(kind, (g.kinds.get(kind) || 0) + 1);
      groups.set(o.reason, g);
    }
  }
  const omitted = [...groups.values()].map((g) => ({
    reason: g.reason,
    count: g.count,
    chars: g.chars,
    kinds: [...g.kinds.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k, n]) => `${k} ${n}`)
      .join(', '),
  }));
  const budget = reports.reduce(
    (acc, r) => ({
      chars: acc.chars + (r.budget?.chars || 0),
      used: acc.used + (r.budget?.used || 0),
      exceeded: acc.exceeded || Boolean(r.budget?.exceeded),
    }),
    { chars: 0, used: 0, exceeded: false },
  );
  const retained = reports.reduce(
    (acc, r) => ({
      count: acc.count + (r.retained?.count || 0),
      chars: acc.chars + (r.retained?.chars || 0),
    }),
    { count: 0, chars: 0 },
  );
  const focused = reports.find((r) => r.focus);
  const focus = focused ? `${focused.focus.terms} terms from this message` : null;
  const conflicts = reports.flatMap((r) =>
    (r.conflicts || []).map((c) => `${c.kind}: ${(c.ids || []).join(', ')}`),
  );
  const omittedCount = omitted.reduce((n, o) => n + o.count, 0);
  // Instruction files: what was composed, and each duplicate with the copy kept in its place.
  const instructions = reports.length > 0 && reports.every((r) => r.subject === 'instructions');
  const duplicates = reports.flatMap((r) =>
    (r.omitted || [])
      .filter((o) => o.duplicateOf)
      .map((o) => ({ id: o.id, reason: o.reason, keptIn: o.duplicateOf })),
  );
  const notice = instructions
    ? `${selected.length} instruction files were composed for this layer; ${omittedCount} entries were left out (files hidden from this audience, duplicate files or duplicate sections). Preparation is not acknowledgment of what the model retained.`
    : layer.included === false
      ? `This layer was not included in the prepared input for this turn. ${selected.length} of ${retained.count} retained records had been selected; the full owned log stays searchable with the memory tool.`
      : `${selected.length} of ${retained.count} owned records were prepared as model input; ${omittedCount} were left out for the reasons below. Preparation is not acknowledgment of what the model retained. The full owned log stays searchable with the memory tool.`;
  return {
    subject: instructions ? 'instructions' : 'memory',
    selected,
    omitted,
    budget,
    retained,
    focus,
    conflicts,
    notice,
    currentMessages,
    exclusions,
    duplicates,
  };
}

/**
 * The delivery record of a historical turn: what each included layer delivered. Read from the trace
 * when it carries one, otherwise from the matching durable message. Never derived from current
 * runtime state. Returns null when nothing was recorded.
 */
export function deliverySummary(trace, message) {
  const source = trace?.delivery ? 'trace' : message?.meta?.delivery ? 'message' : null;
  if (!source) return null;
  const delivery = source === 'trace' ? trace.delivery : message.meta.delivery;
  const layers = Array.isArray(delivery.layers)
    ? delivery.layers.map((l) => ({
        id: l.id,
        deliveredHash: l.deliveredHash,
        deliveredRevision: Number.isInteger(l.deliveredRevision) ? l.deliveredRevision : null,
      }))
    : [];
  const committed = Array.isArray(delivery.committed) ? delivery.committed : [];
  return { source, layers, committed, provenance: layers.length ? 'recorded' : 'unavailable' };
}

function selectionIdentity(identity) {
  return `message ${identity.messageId}; thread ${identity.threadId}; project ${identity.projectId ?? 'not assigned'}`;
}

function selectedDetail(s) {
  const parts = [];
  if (s.kind) parts.push(s.kind);
  if (Array.isArray(s.matched) && s.matched.length) parts.push(`matched ${s.matched.join(', ')}`);
  if (s.truncated)
    parts.push(
      Array.isArray(s.ranges) && s.ranges.length
        ? `excerpt chars ${s.ranges.map(([a, b]) => `${a}-${b}`).join(', ')}`
        : 'excerpt',
    );
  parts.push(`${s.chars} chars`);
  return parts.join('; ');
}

// ---------------------------------------------------------------------------
// Warden inspection (CORE-006 M1/M2). Everything below reads recorded fields only: the decoration
// frozen in the turn's injection artifact and the journalled chorus calls. Absent data is labelled
// absent; nothing is inferred or recomputed.
// ---------------------------------------------------------------------------

/** The chorus call a moment made, as recorded. Absence is labelled; nothing is filled from current
 * source. Recorded input is not receipt by the hosted Chorus. */
export function participantRequest(request) {
  if (!request || typeof request !== 'object') return { state: 'not-recorded' };
  const phase = typeof request.phase === 'string' ? request.phase : null;
  if (request.status === 'not-sent')
    return {
      state: 'not-sent',
      phase,
      reason: typeof request.reason === 'string' && request.reason.length ? request.reason : null,
    };
  if (request.status === 'unobserved')
    return {
      state: 'unobserved',
      phase,
      reason: typeof request.reason === 'string' && request.reason.length ? request.reason : null,
    };
  if (request.status === 'supplied' && Array.isArray(request.messages)) {
    return {
      state: 'recorded',
      phase,
      providerId: typeof request.providerId === 'string' ? request.providerId : null,
      capturedAt: Number.isFinite(request.capturedAt) ? request.capturedAt : null,
      messages: request.messages
        .filter((m) => m && typeof m.role === 'string' && typeof m.content === 'string')
        .map((m) => ({ role: m.role, content: m.content })),
    };
  }
  return { state: 'not-recorded' };
}

/** Each Warden's answer at the historical preparation of a turn: its outcome, what it said, and the
 * chorus call it came from. */
export function wardenParticipants(injection, phases) {
  let decoration = injection?.decoration;
  if ((!decoration || typeof decoration !== 'object') && Array.isArray(phases)) {
    // No delivered artifact (failed or interrupted turn): the sealed advice row journalled before the central call.
    const sealed = phases
      .filter(
        (row) =>
          row?.phase === 'advice' &&
          !row.record?.retryOf &&
          Array.isArray(row.record?.participants),
      )
      .at(-1);
    if (sealed)
      decoration = {
        participants: sealed.record.participants.map((p) => ({
          id: p.domain,
          outcome: p.outcome,
          reason: p.reason,
          request: p.request,
          provenance: { snippets: p.snippets },
        })),
        omissions: [],
        conflicts: [],
        input: { hash: sealed.record.inputHash, capturedAt: sealed.record.sealedAt },
        source: 'journal',
      };
  }
  if (!decoration || typeof decoration !== 'object') return null;
  const list = Array.isArray(decoration.participants) ? decoration.participants : [];
  const participants = list.map((p) => {
    const prov = p?.provenance && typeof p.provenance === 'object' ? p.provenance : {};
    return {
      id: String(p?.id ?? 'unknown'),
      outcome: p?.outcome && typeof p.outcome === 'object' ? p.outcome : null,
      reason: typeof p?.reason === 'string' && p.reason.length ? p.reason : null,
      confidence: Number.isFinite(prov.confidence) ? prov.confidence : null,
      snippets: Array.isArray(prov.snippets)
        ? prov.snippets.filter((s) => typeof s === 'string')
        : [],
      layers: Array.isArray(prov.layers) ? prov.layers : [],
      request: participantRequest(p?.request),
    };
  });
  return {
    participants,
    omissions: Array.isArray(decoration.omissions) ? decoration.omissions : [],
    conflicts: Array.isArray(decoration.conflicts) ? decoration.conflicts : [],
    capturedAt: decoration.input?.capturedAt ?? null,
    inputHash: decoration.input?.hash ?? null,
  };
}

/** A middleware annotation of the dispatch: recorded on the execute span (like the injection artifact),
 * with the root as fallback for older or flattened records. */
function dispatchAnnotation(trace, key) {
  const agentMeta =
    trace?.detail?.messages?.find?.((m) => m?.actor === 'agent')?.meta ?? trace?.selectedTurn?.meta;
  if (
    agentMeta?.phases &&
    typeof agentMeta.phases === 'object' &&
    agentMeta.phases[key] !== undefined
  )
    return agentMeta.phases[key];
  const execute = traceSpans(trace?.root)
    .filter((span) => span.kind === 'execute')
    .at(-1);
  return execute?.annotations?.[key] ?? trace?.root?.annotations?.[key];
}

/** A turn's journalled rows of one phase, from the retained trace. */
function phaseRows(trace, phase) {
  const rows = Array.isArray(trace?.detail?.phases) ? trace.detail.phases : [];
  return rows.filter((row) => row?.phase === phase && row.record && typeof row.record === 'object');
}

/** Guard history from durable phase rows: one request row per moment (pending until an outcome row
 * references it) joined with that moment's outcome row. Null when the turn has none. */
function durableGuardEntries(trace) {
  const requests = phaseRows(trace, 'guard-request'),
    outcomes = phaseRows(trace, 'guard-outcome');
  if (!requests.length && !outcomes.length) return null;
  const requestById = new Map(requests.map((row) => [row.id, row]));
  const slots = new Map();
  const key = (row) => row.record.observation?.momentId ?? row.id;
  const slot = (row) => {
    const k = key(row);
    if (!slots.has(k))
      slots.set(k, {
        observation: row.record.observation ?? {},
        correlation: row.record.correlation ?? null,
        wraps: row.record.wraps ?? null,
        requests: [],
        outcomes: [],
      });
    return slots.get(k);
  };
  for (const row of requests) slot(row).requests.push(row);
  for (const row of outcomes) slot(row).outcomes.push(row);
  return [...slots.values()].map(({ observation, correlation, wraps, requests, outcomes }) => {
    // The earliest outcome row settles the moment; later rows for it are a recorded conflict.
    const [settledRow, ...duplicates] = outcomes;
    const settled = settledRow?.record ?? null;
    // Join only through the outcome's explicit reference, and only to a request row of the same
    // thread, turn, dispatch and moment. Never the latest request.
    const ref = typeof settled?.requestRecord === 'string' ? settled.requestRecord : null;
    const row = ref ? requestById.get(ref) : undefined;
    const sameOwner =
      !!row &&
      ['threadId', 'turnId', 'dispatchId'].every(
        (field) => (row[field] ?? null) === (settledRow[field] ?? null),
      ) &&
      ['momentId', 'tool', 'callId', 'agentId', 'dispatchId'].every(
        (field) =>
          (row.record.observation?.[field] ?? null) ===
          (settledRow.record.observation?.[field] ?? null),
      );
    const unreferenced = requests.filter((r) => r.id !== ref);
    const reference = !settled
      ? unreferenced.length
        ? 'unreferenced'
        : 'none'
      : ref
        ? !row
          ? 'missing'
          : !sameOwner
            ? 'foreign'
            : 'resolved'
        : settled.requestJournal === 'failed'
          ? 'journal-failed'
          : settled.requestJournal === 'absent'
            ? 'journal-absent'
            : 'none';
    const pendingRow = settled ? undefined : unreferenced.at(-1);
    return {
      source: 'journal',
      observation,
      correlation,
      wraps,
      status: settled
        ? typeof settled.status === 'string'
          ? settled.status
          : 'unrecorded'
        : 'pending',
      error: typeof settled?.error === 'string' ? settled.error : undefined,
      failed: Array.isArray(settled?.failed) ? settled.failed : [],
      findings: Number.isInteger(settled?.findings) ? settled.findings : null,
      outcomes: Array.isArray(settled?.outcomes) ? settled.outcomes : [],
      unanswered: Array.isArray(settled?.unanswered) ? settled.unanswered : [],
      request:
        reference === 'resolved'
          ? row.record.request
          : pendingRow
            ? pendingRow.record.request
            : undefined,
      reference,
      requestRecord: ref ?? pendingRow?.id ?? null,
      ...(duplicates.length
        ? { conflict: 'duplicate-outcome', duplicates: duplicates.map((d) => d.id) }
        : {}),
    };
  });
}

/** Guard moments of a turn: the journalled rows, else the turn's own record. Null when it has none. */
export function guardOutcomes(trace) {
  const guards = durableGuardEntries(trace) ?? dispatchAnnotation(trace, 'guards');
  if (!Array.isArray(guards)) return null;
  return guards.map((entry) => {
    const o = entry?.observation && typeof entry.observation === 'object' ? entry.observation : {};
    const outcomes = Array.isArray(entry?.outcomes)
      ? entry.outcomes.map((x) => ({
          domain: String(x?.domain ?? 'unknown'),
          outcome: x?.outcome && typeof x.outcome === 'object' ? x.outcome : null,
          findings: Number.isInteger(x?.findings) ? x.findings : 0,
          error: typeof x?.error === 'string' && x.error.length ? x.error : null,
        }))
      : [];
    return {
      tool: typeof o.tool === 'string' ? o.tool : 'unknown',
      // The moment: one call (`guard: per-call`), or a turn's whole tool activity (`calls` of them).
      calls: Number.isInteger(o.calls) ? o.calls : null,
      wraps: typeof entry?.wraps === 'string' ? entry.wraps : null,
      callId: typeof o.callId === 'string' ? o.callId : null,
      dispatchId: typeof o.dispatchId === 'string' ? o.dispatchId : null,
      agentId: typeof o.agentId === 'string' ? o.agentId : null,
      source: entry?.source === 'journal' ? 'journal' : 'turn-meta',
      correlation: typeof entry?.correlation === 'string' ? entry.correlation : null,
      status: typeof entry?.status === 'string' ? entry.status : 'unrecorded',
      error: typeof entry?.error === 'string' ? entry.error : null,
      conflict: typeof entry?.conflict === 'string' ? entry.conflict : null,
      duplicates: Array.isArray(entry?.duplicates) ? entry.duplicates : [],
      failed: Array.isArray(entry?.failed) ? entry.failed : [],
      findings: Number.isInteger(entry?.findings) ? entry.findings : null,
      unanswered: Array.isArray(entry?.unanswered)
        ? entry.unanswered.map((u) => ({
            kind: String(u?.kind ?? 'unknown'),
            reason: typeof u?.reason === 'string' ? u.reason : null,
          }))
        : [],
      request: participantRequest(entry?.request),
      reference: typeof entry?.reference === 'string' ? entry.reference : null,
      requestRecord: typeof entry?.requestRecord === 'string' ? entry.requestRecord : null,
      outcomes,
    };
  });
}
