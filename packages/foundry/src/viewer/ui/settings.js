/**
 * @atlas
 * @kind component
 * @partOf feature:viewer, primitive:settings
 */
/**
 * Settings pages — Foundry-wide at /settings/:section, per project at
 * /projects/:id/settings/:section (ui/route.js).
 *
 * Layout: scope + section nav | editor. "Ask the Forge Master" starts a Forge Master thread
 * drafted with the page's scope, section and selected item.
 */

import { AboutSection } from './about-settings.js';
import { AccessSettings } from './access-settings.js';
import { AppearanceSection } from './appearance-settings.js';
import { ArchiveSettings, ProjectArchive } from './archive-settings.js';
import { ComingSoon } from './coming-soon.js';
import { ProjectConversations } from './conversation-members.js';
import { devMode, setDevMode } from './dev-mode.js';
import { DevicesSection } from './devices.js';
import { FeedbackSettings } from './feedback.js';
import { FilePicker } from './file-picker.js';
import { IntegrationSection } from './integration-settings.js';
import { KeychainSection } from './keychain-settings.js';
import { KingdomSettings } from './kingdom-settings.js';
import { effect, html, signal, useEffect, useState } from './lib.js';
import { MessageBoxSection } from './message-box.js';
import { viewportWidth } from './panel-sizes.js';
import { ProfileSection } from './profile-settings.js';
import { ChorusSwitch, ProjectOverrides, ProjectSources } from './project-setting-rows.js';
import { ProvidersSection } from './provider-settings.js';
import {
  FOUNDRY_SETTINGS,
  navigate,
  onLink,
  PROJECT_SETTINGS,
  route,
  settingsPath,
} from './route.js';
import { openNewThread } from './run-picker.js';
import { ActivitySection, AgentsSection, LayersSection } from './runtime-panels.js';
import { SettingRow } from './setting-row.js';
import { afterProjectStart, authFetch, projects, selectScope, showToast } from './store.js';
import { Switch } from './switch.js';
import { ProjectAgent, ProjectWork, ThreadSettings } from './thread-settings.js';

export const settingsConfig = signal(null);
effect(() => {
  afterProjectStart.value = settingsConfig.value?.afterProjectStart ?? 'attention';
});
/** A setting Search jumped to ({ path, description, value, source, section, projectId }): its section shows it highlighted. */
export const settingsHighlight = signal(null);

const SOURCE_TEXT = {
  yours: 'Set by you',
  everyone: 'Set for everyone (the repository’s .foundry/project.json)',
  default: 'Default',
};

/**
 * The element showing a setting: the `[data-setting]` whose path is the setting's or the longest
 * prefix of it at a dot (`agents.worker` for `agents.worker.model`), inside the settings body.
 */
export function settingAnchor(root, path) {
  let best = null;
  for (const el of root.querySelectorAll('[data-setting]')) {
    const own = el.dataset.setting;
    if (
      (own === path || path.startsWith(`${own}.`)) &&
      own.length > (best?.dataset.setting.length ?? -1)
    )
      best = el;
  }
  return best;
}

const ANCHOR_WAIT_MS = 3000;

/** Scroll to and highlight the searched setting's field; 'missed' when the section shows none. */
function useSettingAnchor(setting, active) {
  const [state, setState] = useState('looking');
  useEffect(() => {
    setState('looking');
    if (!setting || !active) return;
    let anchored = null;
    const started = Date.now();
    const timer = setInterval(() => {
      const root = document.querySelector('.settings-body');
      const el = root && settingAnchor(root, setting.path);
      if (el) {
        anchored = el;
        el.classList.add('setting-searched');
        el.scrollIntoView({ block: 'center' });
        setState('found');
        clearInterval(timer);
      } else if (Date.now() - started > ANCHOR_WAIT_MS) {
        setState('missed');
        clearInterval(timer);
      }
    }, 100);
    return () => {
      clearInterval(timer);
      anchored?.classList.remove('setting-searched');
    };
  }, [setting, active]);
  return state;
}

function SearchedSetting({ setting }) {
  return html`<section class="settings-card settings-searched" aria-label=${`Found: ${setting.path}`}>
    <button type="button" class="settings-searched-close" aria-label="Dismiss" onClick=${() => {
      settingsHighlight.value = null;
    }}>✕</button>
    <span class="settings-searched-label">From Search</span>
    <h3><code>${setting.path}</code></h3>
    <p class="settings-desc">${setting.description || 'No description in the config interface.'}</p>
    <dl><dt>Value</dt><dd><code>${setting.value ?? '—'}</code></dd><dt>Comes from</dt><dd>${SOURCE_TEXT[setting.source]}</dd></dl>
  </section>`;
}

const selectedFocus = signal(null); // { kind: "source"|"agent"|"layer"|"provider", id }

// ---------------------------------------------------------------------------
// Data fetching
// ---------------------------------------------------------------------------

export async function loadSettings() {
  try {
    const res = await fetch('/api/settings');
    settingsConfig.value = await res.json();
  } catch {
    showToast('Failed to load settings', 'error');
  }
}

async function saveProjectSection(projectId, section, data) {
  try {
    const res = await fetch(`/api/projects/${projectId}/settings/${section}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (res.ok) {
      await loadSettings();
      showToast('Project settings saved', 'ok');
    } else {
      showToast('Failed to save project settings', 'error');
    }
  } catch {
    showToast('Failed to save', 'error');
  }
}

async function deleteProjectItem(projectId, section, id) {
  try {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/settings/${section}/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) return showToast((await res.json())?.error || 'Failed to delete', 'error');
    await loadSettings();
    showToast(`Removed ${id}`, 'ok');
  } catch {
    showToast('Failed to delete', 'error');
  }
}

// ---------------------------------------------------------------------------
// Shared Field component
// ---------------------------------------------------------------------------

function Field({
  label,
  value,
  onChange,
  type = 'text',
  placeholder,
  mono,
  small,
  disabled,
  onFocus,
}) {
  return html`
    <div class="settings-field">
      <label class="settings-label">${label}</label>
      ${
        type === 'textarea'
          ? html`
        <textarea
          class="settings-input ${mono ? 'mono' : ''} ${small ? 'small' : ''}"
          value=${value ?? ''}
          onInput=${(e) => onChange(e.target.value)}
          onFocus=${onFocus}
          placeholder=${placeholder}
          rows="4"
          disabled=${disabled}
        ></textarea>
      `
          : html`
        <input
          class="settings-input ${mono ? 'mono' : ''} ${small ? 'small' : ''}"
          type=${type}
          value=${value ?? ''}
          onInput=${(e) => onChange(type === 'number' ? Number(e.target.value) : e.target.value)}
          onFocus=${onFocus}
          placeholder=${placeholder}
          disabled=${disabled}
        />
      `
      }
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Source editor — with file picker + content editor
// ---------------------------------------------------------------------------

function SourceContentEditor({ uri }) {
  const [content, setContent] = useState(null);
  const [original, setOriginal] = useState(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const path = uri?.startsWith('file://') ? uri.slice('file://'.length) : null;

  useEffect(() => {
    if (!path) return;
    setLoading(true);
    setError(null);
    fetch(`/api/files?path=${encodeURIComponent(path)}`)
      .then((r) => r.json())
      .then((data) => {
        if (data.error) {
          setError(data.error);
          setContent(null);
        } else {
          setContent(data.content);
          setOriginal(data.content);
        }
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [path]);

  if (!path) {
    return html`
      <div class="source-content-editor">
        <div class="source-content-editor-header">
          Content editing is only available for file:// sources.
        </div>
      </div>
    `;
  }

  const dirty = content !== original;

  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/files', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content }),
      });
      const data = await res.json();
      if (data.error) {
        showToast(data.error, 'error');
      } else {
        setOriginal(content);
        showToast('Saved', 'ok');
      }
    } catch (err) {
      showToast(`Save failed: ${err.message}`, 'error');
    }
    setSaving(false);
  };

  const revert = () => setContent(original);

  return html`
    <div class="source-content-editor">
      <div class="source-content-editor-header">
        <span class="mono">${path}</span>
        ${dirty ? html`<span class="dirty">\u2022 unsaved</span>` : null}
      </div>
      ${
        loading
          ? html`
        <div style="padding: 12px; color: var(--text-dim); font-size: 12px;">Loading...</div>
      `
          : error
            ? html`
        <div style="padding: 12px; color: var(--err); font-size: 12px;">${error}</div>
      `
            : html`
        <textarea
          class="source-content-editor-area"
          value=${content ?? ''}
          onInput=${(e) => setContent(e.target.value)}
          spellcheck="false"
        ></textarea>
        <div class="source-content-editor-actions">
          <button class="action-btn" onClick=${save} disabled=${!dirty || saving}>
            ${saving ? 'Saving...' : 'Save'}
          </button>
          <button class="action-btn" onClick=${revert} disabled=${!dirty}>Revert</button>
        </div>
      `
      }
    </div>
  `;
}

function SourceEditor({ source, onSave, onDelete, onFocusChange }) {
  const [draft, setDraft] = useState({ ...source });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [showEditor, setShowEditor] = useState(false);
  const update = (k, v) => setDraft({ ...draft, [k]: v });

  const pathFromUri = draft.uri?.startsWith('file://') ? draft.uri.slice('file://'.length) : null;
  const isFileSource = !!pathFromUri;

  const handlePick = (abs) => {
    update('uri', `file://${abs}`);
    setPickerOpen(false);
  };

  const onAnyFocus = () => onFocusChange?.({ kind: 'source', id: draft.id });

  return html`
    <div class="settings-card" data-setting=${`sources.${draft.id}`} onFocusin=${onAnyFocus}>
      <div class="settings-card-header">
        <span class="settings-card-title">${draft.id}</span>
        <span class="settings-card-kind">${draft.type}</span>
        <label class="settings-toggle">
          <input type="checkbox" checked=${draft.enabled} onChange=${(e) => update('enabled', e.target.checked)} />
          ${draft.enabled ? 'enabled' : 'disabled'}
        </label>
      </div>

      <${Field} label="Label" value=${draft.label} onChange=${(v) => update('label', v)} />

      <div class="settings-field">
        <label class="settings-label">URI / Path</label>
        <div class="file-picker-inline">
          <input
            class="settings-input mono"
            type="text"
            value=${draft.uri ?? ''}
            onInput=${(e) => update('uri', e.target.value)}
            placeholder="file://path or postgres://..."
          />
          <button type="button" class="file-picker-btn" onClick=${() => setPickerOpen(true)}>
            Browse\u2026
          </button>
        </div>
      </div>

      ${
        isFileSource
          ? html`
        <button class="source-editor-toggle" onClick=${() => setShowEditor(!showEditor)}>
          ${showEditor ? 'Hide content editor' : 'Edit file content'}
        </button>
      `
          : null
      }

      ${isFileSource && showEditor ? html`<${SourceContentEditor} uri=${draft.uri} />` : null}

      <div class="settings-card-actions">
        <button class="action-btn" onClick=${() => onSave(draft)}>Save</button>
        <button class="action-btn danger" onClick=${() => onDelete(draft.id)}>Remove</button>
      </div>

      <${FilePicker}
        open=${pickerOpen}
        startPath=${pathFromUri}
        mode="file"
        onCancel=${() => setPickerOpen(false)}
        onPick=${handlePick}
      />
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Project chorus (read-only)
// ---------------------------------------------------------------------------

/** The project's chorus: whether its threads have Wardens, why not, and its hosted Chorus as last reported. */
function ProjectChorus({ projectId }) {
  const [view, setView] = useState(undefined);
  useEffect(() => {
    let live = true;
    setView(undefined);
    fetch(`/api/projects/${encodeURIComponent(projectId)}/chorus`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => live && setView(body ?? null))
      .catch(() => live && setView(null));
    return () => {
      live = false;
    };
  }, [projectId]);
  if (view === undefined) return html`<div class="settings-empty">Reading the Wardens…</div>`;
  if (view === null)
    return html`<div class="settings-empty">The Wardens could not be read; check the project's settings.</div>`;
  const { chorus, host } = view;
  return html`
    <div class="settings-card" data-setting="chorus">
      <div class="settings-card-header">
        <span class="settings-card-title">Wardens</span>
        <span class="settings-desc">${chorus.on ? 'On: the hosted Chorus serves this project' : 'Off: no Wardens run'}</span>
      </div>
      ${
        chorus.reason
          ? html`<p class="settings-desc">${chorus.enabled ? 'Wardens are on, but ' : ''}${chorus.reason}.</p>`
          : null
      }
      ${
        host
          ? html`<p class="settings-desc">Chorus host: ${host.status}${host.reason ? ` (${host.reason})` : ''}; ${host.held} of ${host.expected} Wardens ready${
              host.wardensDown?.length ? `; down: ${host.wardensDown.join(', ')}` : ''
            }${host.rosterRevision ? html`; roster <code>${host.rosterRevision.slice(0, 12)}</code>` : ''}.</p>`
          : null
      }
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Scope + section navigation
// ---------------------------------------------------------------------------

function settingsSections(projectId) {
  return projectId ? PROJECT_SETTINGS : FOUNDRY_SETTINGS;
}

function sectionOption([id, label, , soon]) {
  return html`<option key=${id} value=${id}>${soon ? `${label} (soon)` : label}</option>`;
}

function SettingsNav({ projectId, section, projectList, sections, compact }) {
  const projectHref = settingsPath(projectId ?? projectList[0]?.id);
  const known = !projectId || projectList.some((p) => p.id === projectId);
  return html`
    <nav class="settings-nav" aria-label="Settings">
      <div class="settings-scope" aria-label="Settings scope">
        <a href=${settingsPath(null)} aria-current=${projectId ? undefined : 'page'}
          class="settings-scope-tab ${projectId ? '' : 'active'}" onClick=${onLink}>Foundry</a>
        ${
          projectList.length || projectId
            ? html`<a href=${projectHref} aria-current=${projectId ? 'page' : undefined}
                class="settings-scope-tab ${projectId ? 'active' : ''}" onClick=${onLink}>Project</a>`
            : html`<span class="settings-scope-tab disabled" title="Add a project first">Project</span>`
        }
      </div>
      ${
        projectId
          ? html`<select class="settings-input small settings-project-select" aria-label="Project"
              value=${projectId}
              onChange=${(e) => navigate(settingsPath(e.target.value, section))}>
              ${known ? null : html`<option value=${projectId}>${projectId} (not registered)</option>`}
              ${projectList.map((p) => html`<option key=${p.id} value=${p.id}>${p.label}</option>`)}
            </select>`
          : html`<p class="settings-scope-note">Applies across projects.</p>`
      }
      ${
        !compact &&
        html`<ul class="settings-sections">
        ${sections.map(([id, label, group, soon], i) => {
          const heading = group && group !== sections[i - 1]?.[2];
          return html`
            ${heading ? html`<li key=${`group-${group}`} class="settings-group" role="presentation">${group}</li>` : null}
            <li key=${id} class=${group ? 'settings-grouped' : ''}>
              <a href=${settingsPath(projectId, id)} aria-current=${section === id ? 'page' : undefined}
                class="settings-section ${section === id ? 'active' : ''}" onClick=${onLink}>${label}${
                  soon ? html` <span class="coming-soon">soon</span>` : null
                }</a>
            </li>`;
        })}
      </ul>`
      }
      ${
        !(compact && projectId) &&
        html`<label class="dev-mode-switch settings-dev-mode">
        <${Switch} checked=${devMode.value} label="Dev mode"
          onChange=${setDevMode} />
        <span>Dev mode<span class="settings-desc">Shows dev-only fields, such as a custom Kingdom URL.</span></span>
      </label>`
      }
    </nav>
  `;
}

// ---------------------------------------------------------------------------
// Settings page
// ---------------------------------------------------------------------------

const saved = (next) => {
  settingsConfig.value = next;
};

function FoundrySection({ section, config }) {
  const projectList = Object.entries(config.projects ?? {}).map(([id, p]) => ({
    id,
    label: p.label || id,
  }));
  if (section === 'profile') return html`<${ProfileSection} onSaved=${saved} />`;
  if (section === 'appearance')
    return html`<${AppearanceSection} config=${config} onSaved=${saved} />`;
  if (section === 'messagebox')
    return html`<${MessageBoxSection} config=${settingsConfig.value} onSave=${async (patch) => {
      const res = await authFetch('/api/settings/messageBox', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return showToast(body.error || 'Could not save', 'error');
      saved(body);
      showToast('Saved for you', 'ok');
    }} />`;
  if (section === 'about') return html`<${AboutSection} />`;
  if (section === 'loops')
    return html`<${ComingSoon} card=${true} what="Save a loop from a message’s menu and reuse it in another thread." />`;
  if (section === 'skills')
    return html`<${ComingSoon} card=${true} what="Manage Foundry skills here. Your agent keeps its own skills." />`;
  if (section === 'providers')
    return html`<${ProvidersSection} vendors=${config.vendors} onSaved=${saved} />`;
  if (section === 'kingdom')
    return html`<${KingdomSettings} /><${AccessSettings} onSaved=${loadSettings} />`;
  if (section === 'archive') return html`<${ArchiveSettings} projects=${projectList} />`;
  if (section === 'github')
    return html`<${IntegrationSection} key="github" id="github" name="GitHub" />`;
  if (section === 'linear')
    return html`<${IntegrationSection} key="linear" id="linear" name="Linear" />`;
  if (section === 'devices')
    return html`<${DevicesSection} projectIds=${JSON.stringify(projects.value.map((p) => p.id))}
      kingdomPaired=${!!config.kingdomIntegrations?.length} />`;
  if (section === 'keychain') return html`<${KeychainSection} />`;
  if (section === 'threads')
    return html`<${ThreadSettings} config=${config} onSaved=${loadSettings} />`;
  if (section === 'layers') return html`<${LayersSection} />`;
  if (section === 'agents') return html`<${AgentsSection} />`;
  if (section === 'activity') return html`<${ActivitySection} />`;
  if (section === 'feedback')
    return html`<${FeedbackSettings} feedback=${config.feedback} onSaved=${saved} />`;
  return null;
}

/** A project page whose settings are this person's alone: the chip says so, ⋯ says why. */
function PersonalRow({ path, label, why }) {
  return html`<section class="settings-card setting-rows">
    <${SettingRow} path=${path} label=${label} help="Set on this machine, for you." source="yours"
      actions=${{ me: 'Set below', everyone: why, reset: 'Set below' }} />
  </section>`;
}

function ProjectSection({ section, projectId, project, onFocusChange }) {
  // The chorus view is read again after its switch saves.
  const [chorusRead, setChorusRead] = useState(0);
  if (!project)
    return html`<div class="settings-empty">This project is not registered with Foundry.</div>`;
  if (section === 'integrations')
    return html`<${PersonalRow} path="kingdomAccess" label="Integration grants"
        why="Your grants come from your Kingdom; each teammate pairs their own" />
      <${AccessSettings} key=${projectId} projectId=${projectId} onSaved=${loadSettings} />`;
  if (section === 'archive')
    return html`<${PersonalRow} path="archive" label="Archive"
        why="Where your sessions are archived is yours; each teammate connects their own" />
      <${ProjectArchive} key=${projectId} projectId=${projectId} />`;
  if (section === 'gloss')
    return html`<${ComingSoon} card=${true} ticket="VIEWER-004"
      what="Gloss: margin commentary kept beside the code instead of in it, for this project's agents to read. It arrives with Foundry's code viewer." />`;
  if (section === 'chorus')
    return html`<${ChorusSwitch} key=${`switch-${projectId}`} projectId=${projectId}
        onSaved=${async () => {
          await loadSettings();
          setChorusRead((n) => n + 1);
        }} />
      <${ProjectChorus} key=${`${projectId}-${chorusRead}`} projectId=${projectId} />`;
  if (section === 'work')
    return html`<${ProjectWork} key=${projectId} config=${settingsConfig.value} projectId=${projectId} onSaved=${loadSettings} />`;
  if (section === 'agent')
    return html`<${ProjectAgent} key=${projectId} config=${settingsConfig.value} projectId=${projectId} onSaved=${loadSettings} />`;
  if (section === 'conversations')
    return html`<${ProjectConversations} key=${projectId} projectId=${projectId} />`;
  if (section === 'overrides')
    return html`<${ProjectOverrides} key=${projectId} projectId=${projectId} onSaved=${loadSettings} />`;
  if (section === 'sources')
    return html`<${ProjectSources} key=${projectId} projectId=${projectId} sources=${project.sources}
      editor=${(id, source) => html`<${SourceEditor}
        key=${id}
        source=${source}
        onSave=${(next) => saveProjectSection(projectId, 'sources', { [next.id]: next })}
        onDelete=${(gone) => deleteProjectItem(projectId, 'sources', gone)}
        onFocusChange=${onFocusChange}
      />`} />`;
  return null;
}

export function SettingsPage() {
  const config = settingsConfig.value;
  const { projectId, section } = route.value;
  const focus = selectedFocus.value;
  const highlight = settingsHighlight.value;
  const searched =
    highlight &&
    highlight.section === section &&
    (highlight.projectId ?? null) === (projectId ?? null)
      ? highlight
      : null;
  const anchor = useSettingAnchor(searched, !!config);

  useEffect(() => {
    if (!config) loadSettings();
  }, []);
  useEffect(() => {
    selectedFocus.value = null;
  }, [projectId, section]);

  if (!config)
    return html`<main class="settings-page"><div class="settings-empty">Loading settings…</div></main>`;

  const project =
    projectId && Object.hasOwn(config.projects ?? {}, projectId)
      ? config.projects[projectId]
      : null;
  const projectList = Object.entries(config.projects ?? {}).map(([id, p]) => ({
    id,
    label: p.label || id,
  }));
  const sections = settingsSections(projectId);
  const compact = viewportWidth.value <= 720;
  const label = sections.find(([id]) => id === section)?.[1];
  const onFocusChange = (next) => {
    selectedFocus.value = next;
  };
  // Asking the Forge Master starts a thread in its scope, the page it was asked from in its draft.
  const askForgeMaster = () => {
    const where = `${projectId ? `${project?.label || projectId}'s ` : ''}${label} settings${focus ? ` (${focus.kind} ${focus.id})` : ''}`;
    navigate('/');
    selectScope('@forge');
    openNewThread({ where: '@forge', draft: `About the ${where}: ` });
  };

  return html`
    <main class="settings-page">
      <${SettingsNav} projectId=${projectId} section=${section} projectList=${projectList} sections=${sections} compact=${compact} />
      <div class="settings-main">
        <header class="settings-page-header">
          <div class=${compact ? 'visually-hidden' : 'settings-heading'}>
            <span class="settings-breadcrumb">${projectId ? project?.label || projectId : 'Foundry'}</span>
            <h1 class="settings-title">${label}</h1>
          </div>
          ${
            compact &&
            html`<select class="settings-input settings-picker" aria-label="Settings section" value=${section}
            onChange=${(e) => navigate(settingsPath(projectId, e.target.value))}>
            ${sections.map((item, i) => {
              const group = item[2];
              if (!group) return sectionOption(item);
              if (sections[i - 1]?.[2] === group) return null;
              return html`<optgroup key=${group} label=${group}>${sections.filter((row) => row[2] === group).map(sectionOption)}</optgroup>`;
            })}
          </select>`
          }
          ${focus ? html`<span class="settings-title-focus">${focus.kind}:${focus.id}</span>` : null}
          <button type="button" class="action-btn settings-chat-view"
            title="Start a Forge Master thread about these settings" onClick=${askForgeMaster}>Ask the Forge Master</button>
        </header>
        <div class="settings-body">
          ${searched && anchor === 'missed' ? html`<${SearchedSetting} setting=${searched} />` : null}
          ${
            projectId
              ? html`<${ProjectSection} section=${section} projectId=${projectId} project=${project} onFocusChange=${onFocusChange} />`
              : html`<${FoundrySection} section=${section} config=${config} onFocusChange=${onFocusChange} />`
          }
        </div>
      </div>
    </main>
  `;
}
