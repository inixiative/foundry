/**
 * @atlas
 * @kind component
 * @partOf feature:scheduler, feature:viewer
 */
/**
 * Scheduled, a workspace view beside Threads, Board and Watchtower (⌥D): the work that runs on its
 * own, as long-running processes, never as a list of runs (Aron, 2026-11-29: "I should be able to
 * look at the scheduler and see less about individual runs… and more about processes that I'm
 * trying to interact with over a long timescale"). Each schedule is one card: its Where, time, next
 * run, a strip of its last runs and what the newest came to (the run's `set_status` text, else its
 * last reply). The scheduler archives a finished run; it stays readable from the strip and its past
 * runs. A schedule whose newest run waits on you, or that misbehaves (its run could not start, or
 * one run is stuck past its due times), is under Needs you. A run that waits on you is also
 * promoted into Attention and the Board (attention.js `promotedRunIds`); a run that could not start
 * has no thread to promote. Open a card for its past runs, run it now, pause, edit or remove it; an
 * agent's draft waits under Drafts for Accept. Below, every open thread running a loop. Schedules
 * are local to this Foundry, in its settings, never committed (`scheduler/`, `/api/schedules`).
 */
import { html, useEffect, useState } from './lib.js';
import { WherePicker } from './run-picker.js';
import {
  activeThreadId,
  allThreads,
  authFetch,
  openCustomView,
  openScheduleId,
  SCHEDULED_VIEW,
  schedules,
  selectThread,
} from './store.js';
import { TabIcon } from './tab-icons.js';
import { projectLabel } from './thread-labels.js';
import { isClosedThread } from './thread-status.js';
import { ThreadNode, threadTree } from './thread-tree.js';

const SCOPE_LABELS = { forge: 'Forge Master', feedback: 'Feedback' };

const whereLabel = (where) =>
  where.kind === 'project'
    ? projectLabel(where.projectId)
    : where.kind === 'scope'
      ? (SCOPE_LABELS[where.scope] ?? where.scope)
      : 'Global';

/** A schedule's Where as the New thread picker's value: null Global, '@<scope>', or a project id. */
const pickerWhere = (where) =>
  where.kind === 'project' ? where.projectId : where.kind === 'scope' ? `@${where.scope}` : null;
const scheduleWhere = (value) =>
  value == null
    ? { kind: 'global' }
    : value.startsWith('@')
      ? { kind: 'scope', scope: value.slice(1) }
      : { kind: 'project', projectId: value };

const when = (ms) =>
  new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

function whenLabel(schedule) {
  const w = schedule.when;
  if (w.every) return `every ${w.every}`;
  if (w.cron) return `cron ${w.cron}${w.tz ? ` (${w.tz})` : ''}`;
  return `once, ${when(Date.parse(w.at))}`;
}

const OUTCOME = { started: 'ran', skipped: 'skipped', failed: 'failed' };

function stateLabel(view) {
  if (view.schedule.draft) return 'draft · waits for you';
  if (view.schedule.paused) return 'paused';
  if (view.nextDueAt) return `next ${when(view.nextDueAt)}`;
  return 'nothing left to run';
}

const ASK_LABELS = {
  'needs-you': 'its latest run needs you',
  blocked: "its latest run can't go on",
  failed: 'its latest run failed',
  prompt: 'its latest run waits on an approval',
};

/** Why a schedule needs the owner, in a few words, or nothing: a draft is counted apart. */
function needsYouReason(view) {
  if (view.schedule.draft) return null;
  if (view.unhealthy === 'start-failed') return "its last run couldn't start";
  if (view.unhealthy === 'stuck-overlap') return 'one run is still working past its due times';
  if (!view.latest?.open) return null;
  return ASK_LABELS[view.latest.asking] ?? null;
}

/** The Scheduled button's count: drafts waiting for Accept and schedules that need you. */
export const scheduledBadgeCount = () =>
  schedules.value.filter((view) => view.schedule.draft || needsYouReason(view)).length;

async function call(url, method, body) {
  const res = await authFetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

const path = (id, rest = '') => `/api/schedules/${encodeURIComponent(id)}${rest}`;

/**
 * The Scheduled view: Needs you, Schedules and Drafts as cards (each schedule one process), then the
 * threads running a loop; + New schedule in its head.
 */
export function ScheduledView() {
  const [editing, setEditing] = useState(null); // null | 'new' | a schedule id
  const views = schedules.value;
  const drafts = views.filter((view) => view.schedule.draft);
  const needs = views.filter((view) => needsYouReason(view));
  const others = views.filter((view) => !view.schedule.draft && !needsYouReason(view));
  const looping = threadTree(
    allThreads.value.filter((t) => !isClosedThread(t) && t.meta?.loop?.state === 'running'),
  );
  const editView =
    editing && editing !== 'new' ? views.find((v) => v.schedule.id === editing) : null;
  const cards = (list) =>
    list.map(
      (view) =>
        html`<${ScheduleCard} key=${view.schedule.id} view=${view} onEdit=${() => setEditing(view.schedule.id)} />`,
    );
  const section = (title, list, body, empty) =>
    html`<section class="scheduled-section" aria-label=${title}>
      <h3 class="scheduled-section-head"><${TabIcon} tab=${title === 'Loops' ? 'loop' : title === 'Needs you' ? 'attention' : 'scheduled'} />${title}<span class="scheduled-count">${list.length}</span></h3>
      ${list.length ? body : empty ? html`<p class="scheduled-empty">${empty}</p>` : null}
    </section>`;
  return html`<div class="scheduled-view" aria-label="Scheduled">
    <header class="scheduled-head">
      <h2>Scheduled</h2>
      ${editing ? null : html`<button type="button" class="schedule-primary" onClick=${() => setEditing('new')}>+ New schedule</button>`}
    </header>
    ${
      editing
        ? html`<${ScheduleEditor} key=${editing} view=${editView} onDone=${(id) => {
            setEditing(null);
            if (id) openScheduleId.value = id;
          }} />`
        : null
    }
    ${needs.length ? section('Needs you', needs, cards(needs)) : null}
    ${
      others.length || !views.length
        ? section(
            'Schedules',
            others,
            cards(others),
            'No schedules yet. Create one here or ask an agent to schedule work. Each run opens a new thread.',
          )
        : null
    }
    ${drafts.length ? section('Drafts', drafts, cards(drafts)) : null}
    ${section(
      'Loops',
      looping,
      html`<div class="scheduled-loops">${looping.map(
        (n) =>
          html`<${ThreadNode} key=${n.id} thread=${n} selectedId=${activeThreadId.value} onSelect=${selectThread} />`,
      )}</div>`,
      'No loops are running.',
    )}
  </div>`;
}

const HEALTH_LABELS = {
  working: 'working',
  clean: 'finished',
  asked: 'asked you',
  failed: 'failed',
  skipped: 'skipped',
};

/** Its last runs, oldest on the left: one cell each, coloured by how it went; a cell opens its thread. */
function HealthStrip({ health }) {
  if (!health.length) return html`<span class="health-strip health-strip--none">no runs yet</span>`;
  return html`<span class="health-strip" role="list" aria-label="Last runs">${[...health]
    .reverse()
    .map((run) => {
      const tip = `${when(run.dueAt)} · ${HEALTH_LABELS[run.outcome]}`;
      return run.threadId
        ? html`<button type="button" role="listitem" key=${run.runId} class="health-cell" data-outcome=${run.outcome}
            title=${`${tip}: open its thread`} aria-label=${tip} onClick=${() => selectThread(run.threadId)}></button>`
        : html`<span role="listitem" key=${run.runId} class="health-cell" data-outcome=${run.outcome} title=${tip} aria-label=${tip}></span>`;
    })}</span>`;
}

function ScheduleCard({ view, onEdit }) {
  const { schedule, latest } = view;
  const open = openScheduleId.value === schedule.id;
  const reason = needsYouReason(view);
  const outcome = latest?.outcome;
  return html`<article class="scheduled-card ${open ? 'is-open' : ''} ${schedule.draft ? 'is-draft' : ''} ${reason ? 'needs-you' : ''}"
    data-schedule=${schedule.id}>
    <div class="scheduled-card-main" role="button" tabindex="0" aria-expanded=${open} title=${`${schedule.name} · ${schedule.id}`}
      onClick=${() => {
        openScheduleId.value = open ? null : schedule.id;
      }}
      onKeyDown=${(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        openScheduleId.value = open ? null : schedule.id;
      }}>
      <div class="scheduled-card-title">
        <span class="scheduled-card-name">${schedule.name}</span>
        <span class="scheduled-card-where">${whereLabel(view.where)} · ${whenLabel(schedule)}</span>
        <span class="schedule-state" data-state=${schedule.draft ? 'draft' : schedule.paused ? 'paused' : 'on'}>${stateLabel(view)}</span>
      </div>
      ${reason ? html`<div class="scheduled-card-reason" role="status">${reason}</div>` : null}
      ${latest?.text ? html`<p class="scheduled-card-latest">${latest.text}</p>` : null}
    </div>
    <div class="scheduled-card-health"><${HealthStrip} health=${view.health} />
      ${outcome && outcome !== 'working' ? html`<span class="scheduled-streak" data-outcome=${outcome}>${latest.streak} ${HEALTH_LABELS[outcome]} in a row</span>` : null}
    </div>
    <div class="schedule-actions">
      ${
        latest
          ? html`<button type="button" class=${reason ? 'schedule-primary' : ''} onClick=${() => selectThread(latest.threadId)}>Open latest run</button>`
          : null
      }
      <button type="button" class="schedule-link" onClick=${() => {
        openScheduleId.value = open ? null : schedule.id;
      }}>${open ? 'Hide' : 'Past runs and actions'}</button>
    </div>
    ${open ? html`<${ScheduleDetail} view=${view} onEdit=${onEdit} />` : null}
  </article>`;
}

function ScheduleDetail({ view, onEdit }) {
  const { schedule } = view;
  const [runs, setRuns] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const lastId = view.lastRun?.id ?? '';
  // Re-read when a new run lands (lastId).
  useEffect(() => {
    let live = true;
    call(path(schedule.id, '/runs?limit=30'), 'GET')
      .then((body) => live && setRuns(body.runs))
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [schedule.id, lastId]);

  const act = (fn) => async () => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const remove = act(async () => {
    if (!confirm(`Remove "${schedule.name}"? Its past runs stay listed in their threads.`)) return;
    await call(path(schedule.id), 'DELETE');
    openScheduleId.value = null;
  });

  return html`<div class="schedule-detail">
    <p class="schedule-prompt">${schedule.prompt}</p>
    ${
      schedule.draft
        ? html`<p class="schedule-draft-note">An agent proposed this; it never runs until you accept it.
            <button type="button" class="schedule-link" onClick=${() => selectThread(schedule.draft.threadId)}>Open the thread that proposed it</button></p>`
        : null
    }
    <div class="schedule-actions">
      ${
        schedule.draft
          ? html`<button type="button" class="schedule-primary" disabled=${busy} onClick=${act(() => call(path(schedule.id, '/accept'), 'POST', { version: view.version }))}>Accept</button>`
          : html`<button type="button" disabled=${busy} onClick=${act(() => call(path(schedule.id, '/run'), 'POST'))}>Run now</button>
            <button type="button" disabled=${busy} onClick=${act(() => call(path(schedule.id, '/pause'), 'POST', { paused: !schedule.paused }))}>${schedule.paused ? 'Resume' : 'Pause'}</button>`
      }
      <button type="button" disabled=${busy} onClick=${onEdit}>Edit</button>
      <button type="button" class="schedule-danger" disabled=${busy} onClick=${remove}>${schedule.draft ? 'Reject' : 'Remove'}</button>
    </div>
    ${error ? html`<p class="schedule-error" role="alert">${error}</p>` : null}
    <div class="schedule-runs-head">Past runs</div>
    ${
      runs === null
        ? html`<div class="rail-empty">Loading…</div>`
        : runs.length
          ? html`<ol class="schedule-runs">${runs.map(
              (run) => html`<li key=${run.id} data-outcome=${run.outcome}>
                <span class="schedule-run-time">${when(run.dueAt)}${run.id.includes(':now:') ? ' · by hand' : ''}</span>
                <span class="schedule-run-outcome">${OUTCOME[run.outcome]}</span>
                ${run.threadId ? html`<button type="button" class="schedule-link" onClick=${() => selectThread(run.threadId)}>open thread</button>` : null}
                ${run.reason ? html`<span class="schedule-run-reason">${run.reason}</span>` : null}
              </li>`,
            )}</ol>`
          : html`<div class="rail-empty">No runs yet.</div>`
    }
  </div>`;
}

const slug = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'schedule';

/** A datetime-local value for an ISO time, in this browser's zone. */
const localInput = (iso) => {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** Make or change a schedule. What it doesn't show (worker, role, model, effort) it keeps. */
function ScheduleEditor({ view, onDone }) {
  const prior = view?.schedule;
  const kind = prior ? (prior.when.every ? 'every' : prior.when.cron ? 'cron' : 'at') : 'every';
  const [form, setForm] = useState({
    name: prior?.name ?? '',
    id: prior?.id ?? '',
    prompt: prior?.prompt ?? '',
    kind,
    every: prior?.when.every ?? '1d',
    cron: prior?.when.cron ?? '0 9 * * 1-5',
    tz: prior?.when.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    at: prior?.when.at ? localInput(prior.when.at) : '',
    where: view ? pickerWhere(view.where) : null,
    paused: !!prior?.paused,
  });
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const set = (key) => (e) =>
    setForm({ ...form, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const id = prior?.id ?? (form.id.trim() || slug(form.name));
    const whenValue =
      form.kind === 'every'
        ? { every: form.every.trim() }
        : form.kind === 'cron'
          ? { cron: form.cron.trim(), ...(form.tz.trim() ? { tz: form.tz.trim() } : {}) }
          : { at: form.at ? new Date(form.at).toISOString() : '' };
    const where = scheduleWhere(form.where);
    const { since: _since, draft: _draft, scope: _scope, paused: _paused, ...kept } = prior ?? {};
    const schedule = {
      ...kept,
      id,
      name: form.name.trim(),
      prompt: form.prompt,
      when: whenValue,
      ...(form.paused ? { paused: true } : {}),
    };
    try {
      await call(path(id), 'PUT', { schedule, where });
      onDone(id);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return html`<form class="schedule-editor" onSubmit=${save} aria-label=${prior ? `Edit ${prior.name}` : 'New schedule'}>
    <h3>${prior ? 'Edit schedule' : 'New schedule'}</h3>
    <label>Name<input required maxlength="200" value=${form.name} onInput=${set('name')} placeholder="Morning triage" /></label>
    ${
      prior
        ? null
        : html`<label>ID<input value=${form.id} onInput=${set('id')} placeholder=${slug(form.name || 'schedule')}
            pattern="[a-z0-9][a-z0-9-]{0,63}" title="lowercase letters, digits and dashes" /></label>`
    }
    <label class="schedule-prompt">Prompt<textarea required rows="4" value=${form.prompt} onInput=${set('prompt')}
      placeholder="Describe what the agent should do in each new thread."></textarea></label>
    <${WherePicker} where=${form.where} onChange=${(where) => setForm({ ...form, where })} />
    <label>When<select value=${form.kind} onChange=${set('kind')}>
      <option value="every">Every</option>
      <option value="cron">Cron</option>
      <option value="at">Once</option>
    </select></label>
    ${
      form.kind === 'every'
        ? html`<label>Interval<input required value=${form.every} onInput=${set('every')} pattern="[1-9][0-9]{0,3}[mhd]" title="a count and a unit: 15m, 2h, 1d (at least 5m)" /></label>`
        : form.kind === 'cron'
          ? html`<label>Cron<input required value=${form.cron} onInput=${set('cron')} title="minute hour day-of-month month day-of-week" /></label>
              <label>Time zone<input value=${form.tz} onInput=${set('tz')} /></label>`
          : html`<label>At<input required type="datetime-local" value=${form.at} onInput=${set('at')} /></label>`
    }
    <label class="schedule-check"><input type="checkbox" checked=${form.paused} onChange=${set('paused')} /> Paused</label>
    ${error ? html`<p class="schedule-error" role="alert">${error}</p>` : null}
    <div class="schedule-actions">
      <button type="submit" class="schedule-primary" disabled=${saving}>${prior?.draft ? 'Save and accept' : prior ? 'Save' : 'Schedule it'}</button>
      <button type="button" onClick=${() => onDone(null)}>Cancel</button>
    </div>
  </form>`;
}

/** A run thread's provenance in its header: "scheduled · <name>", opening its schedule's card under Scheduled. */
export function ScheduledLink({ scheduledBy }) {
  if (!scheduledBy) return null;
  const view = schedules.value.find((v) => v.schedule.id === scheduledBy.scheduleId);
  const name = view?.schedule.name ?? scheduledBy.scheduleId;
  const open = () => {
    openCustomView(SCHEDULED_VIEW);
    openScheduleId.value = scheduledBy.scheduleId;
  };
  return html`<button type="button" class="band-pill fork-link" title=${`Started by the schedule "${name}", due ${when(scheduledBy.dueAt)}${view ? ': open it' : ' (since removed)'}`}
    onClick=${open}>scheduled · <b>${name}</b></button>`;
}
