import './moderator.css';
import type {
  ContentSummary,
  ContentView,
  ModDayView,
  ModPublishResponse,
  ModQueueDay,
  ModRankingsResponse,
  ModStatus,
  PublicationState,
  PublicationView,
  ValidationReport,
} from '../../shared/contracts/api.ts';
import type { DailyManifest } from '../../shared/contracts/manifest.ts';
import { addDays, type DayKey } from '../../shared/contracts/time.ts';
import { h, icon, type Child } from '../shell/dom.ts';
import type { IconName } from '../shell/icons.ts';
import { describeMap, drawMapPreview } from '../shell/map-preview.ts';
import { ModRequestError, modApi, type ModApi } from './api.ts';

/**
 * Moderator and operations tools (POSTING "Initialization and settings"
 * list). Loaded on demand from the launch screen for moderators only; every
 * action is authorized again by the server. An operator tool: plain
 * sections, explicit consequences, 44 px targets, keyboard tabs.
 */

type TabId = 'today' | 'queue' | 'import' | 'rankings' | 'health';
const TABS: [TabId, string, IconName][] = [
  ['today', 'Today', 'calendar'],
  ['queue', 'Queue', 'flag'],
  ['import', 'Import', 'share'],
  ['rankings', 'Rankings', 'podium'],
  ['health', 'Health and audit', 'signal'],
];

export type PanelOptions = { opener?: HTMLElement | null; api?: ModApi; host?: HTMLElement };

type Tone = 'ok' | 'warn' | 'bad' | 'info';

const PUBLICATION_TONE: Record<PublicationState, Tone> = {
  READY: 'info',
  CLAIMED: 'info',
  POSTING: 'info',
  PUBLISHED: 'ok',
  RECONCILE_REQUIRED: 'warn',
  REMOVED: 'bad',
  FAILED: 'bad',
};

const chip = (text: string, tone: Tone = 'info'): HTMLSpanElement => h('span', { class: 'mod-chip', data: { tone }, text });

const hashCode = (hash: string): HTMLElement => h('code', { class: 'mod-hash', text: hash, attrs: { title: 'Exact content hash' } });

const dayLabel = (day: DayKey, today: DayKey): string => {
  if (day === today) return `Today, ${day}`;
  if (day === addDays(today, 1)) return `Tomorrow, ${day}`;
  if (day === addDays(today, -1)) return `Yesterday, ${day}`;
  return day;
};

const timeOf = (iso: string | null): string => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '—');

const field = (label: string, control: HTMLElement, hint?: string): HTMLElement => {
  const id = control.id || `mod-f-${Math.random().toString(36).slice(2, 9)}`;
  control.id = id;
  const hintEl = hint ? h('p', { class: 'mod-hint', id: `${id}-hint`, text: hint }) : null;
  if (hintEl) control.setAttribute('aria-describedby', hintEl.id);
  return h('div', { class: 'mod-field' }, h('label', { attrs: { for: id }, text: label }), control, hintEl);
};

const dl = (rows: [string, Child][]): HTMLDListElement =>
  h('dl', { class: 'mod-facts' }, ...rows.flatMap(([term, value]) => [h('dt', { text: term }), h('dd', {}, value)]));

const postLink = (postId: string): HTMLAnchorElement =>
  h('a', {
    text: postId,
    attrs: { href: `https://www.reddit.com/comments/${postId.replace(/^t3_/, '')}`, target: '_blank', rel: 'noopener noreferrer' },
  });

/** The validation report: verdict, issues and simulated routes (samples, never "optimal"). */
export const reportView = (report: ValidationReport | null): HTMLElement => {
  if (!report) return h('p', { class: 'mod-hint', text: 'No validation report stored.' });
  const errors = report.issues.filter((issue) => issue.severity === 'error');
  const warnings = report.issues.filter((issue) => issue.severity === 'warning');
  const verdict = report.ok
    ? chip(`Validation passed${warnings.length ? ` with ${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : ''}`, 'ok')
    : chip(`${errors.length} error${errors.length === 1 ? '' : 's'}, ${warnings.length} warning${warnings.length === 1 ? '' : 's'}`, 'bad');
  const issues =
    report.issues.length > 0
      ? h(
          'ul',
          { class: 'mod-issues' },
          ...report.issues.map((issue) =>
            h(
              'li',
              { data: { severity: issue.severity } },
              h('strong', { text: issue.severity === 'error' ? 'Error' : 'Warning' }),
              h('code', { text: issue.path || '(manifest)' }),
              h('span', { text: issue.message })
            )
          )
        )
      : null;
  const routes =
    report.routes.length > 0
      ? h(
          'div',
          { class: 'mod-table-wrap' },
          h(
            'table',
            { class: 'mod-table' },
            h('caption', { text: 'Simulated baseline routes (heuristic samples, not optimal play)' }),
            h(
              'thead',
              {},
              h('tr', {}, ...['Strategy', 'Banked', 'Spent', 'Bridges', 'First deposit', 'Unreachable'].map((t) => h('th', { attrs: { scope: 'col' }, text: t })))
            ),
            h(
              'tbody',
              {},
              ...report.routes.map((route) =>
                h(
                  'tr',
                  {},
                  h('th', { attrs: { scope: 'row' }, text: route.strategy }),
                  h('td', { text: String(route.score) }),
                  h('td', { text: String(route.spentLogs) }),
                  h('td', { text: String(route.bridgesBuilt) }),
                  h('td', { text: route.firstDepositTick === null ? '—' : `${(route.firstDepositTick / 30).toFixed(1)} s` }),
                  h('td', { text: String(route.unreachableLogs) })
                )
              )
            )
          )
        )
      : null;
  return h('div', { class: 'mod-report' }, h('p', {}, verdict, h('span', { class: 'mod-hint', text: ` Generated ${timeOf(report.generatedAt)}` })), issues, routes);
};

const manifestFacts = (manifest: DailyManifest, hash: string): HTMLElement =>
  dl([
    ['Challenge', `${manifest.challengeId} (#${manifest.dailyNumber})`],
    ['Twist', manifest.description],
    ['Logs', String(manifest.logs.length)],
    ['Bridges', manifest.bridges.length ? manifest.bridges.map((b) => `${b.id} costs ${b.cost}`).join(', ') : 'none'],
    ['Template', `${manifest.templateId} v${manifest.templateVersion} · ${manifest.rulesVersion}`],
    ['Exact hash', hashCode(hash)],
  ]);

class ModeratorPanel {
  readonly dialog: HTMLDialogElement;
  private readonly api: ModApi;
  private readonly opener: HTMLElement | null;
  private readonly body: HTMLElement;
  private readonly live: HTMLElement;
  private readonly tabButtons = new Map<TabId, HTMLButtonElement>();
  private status: ModStatus | null = null;
  private tab: TabId = 'today';
  private review: { dayKey: DayKey; hash: string | null } | null = null;
  private rankingsDay: DayKey | null = null;
  private rankingsPage = 1;
  private importResult: HTMLElement | null = null;
  private busy = false;

  constructor(options: PanelOptions) {
    this.api = options.api ?? modApi;
    this.opener = options.opener ?? null;
    const tablist = h('div', { class: 'mod-tabs', role: 'tablist', label: 'Moderator sections' });
    for (const [id, label, name] of TABS) {
      const button = h(
        'button',
        {
          class: 'mod-tab',
          role: 'tab',
          id: `mod-tab-${id}`,
          attrs: { 'aria-controls': 'mod-tabpanel', 'aria-selected': 'false', tabindex: '-1' },
          onClick: () => this.select(id),
        },
        icon(name),
        h('span', { text: label })
      );
      button.addEventListener('keydown', (event) => this.tabKey(event, id));
      this.tabButtons.set(id, button);
      tablist.append(button);
    }
    this.body = h('div', { class: 'mod-body', id: 'mod-tabpanel', role: 'tabpanel', attrs: { tabindex: '-1' } });
    this.live = h('p', { class: 'mod-live', role: 'status', attrs: { 'aria-live': 'polite' } });
    const refresh = h('button', { class: 'btn', onClick: () => void this.refresh('Refreshed.') }, icon('refresh'), h('span', { text: 'Refresh' }));
    const close = h('button', { class: 'btn', onClick: () => this.dialog.close() }, icon('close'), h('span', { text: 'Close' }));
    this.dialog = h(
      'dialog',
      { class: 'mod-panel', attrs: { 'aria-labelledby': 'mod-title' }, data: { testid: 'mod-panel' } },
      h(
        'header',
        { class: 'mod-head' },
        h('h2', { id: 'mod-title' }, icon('sliders'), h('span', { text: 'Moderator tools' })),
        h('div', { class: 'mod-head-tools' }, refresh, close)
      ),
      tablist,
      this.live,
      this.body
    );
    this.dialog.addEventListener('close', () => {
      this.dialog.remove();
      if (openPanel === this) openPanel = null;
      this.opener?.focus();
    });
    (options.host ?? document.body).append(this.dialog);
    this.dialog.showModal();
    this.select('today', false);
    void this.refresh();
  }

  // ------------------------------------------------------------ plumbing

  private announce(message: string, tone: Tone = 'info'): void {
    this.live.dataset.tone = tone;
    this.live.textContent = message;
  }

  private select(tab: TabId, focus = true): void {
    this.tab = tab;
    for (const [id, button] of this.tabButtons) {
      const active = id === tab;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
      if (active) this.body.setAttribute('aria-labelledby', button.id);
    }
    if (focus) this.tabButtons.get(tab)?.focus();
    this.render();
  }

  private tabKey(event: KeyboardEvent, id: TabId): void {
    const ids = TABS.map(([tab]) => tab);
    const at = ids.indexOf(id);
    const next =
      event.key === 'ArrowRight' ? ids[(at + 1) % ids.length] : event.key === 'ArrowLeft' ? ids[(at - 1 + ids.length) % ids.length] : event.key === 'Home' ? ids[0] : event.key === 'End' ? ids[ids.length - 1] : undefined;
    if (next) {
      event.preventDefault();
      this.select(next);
    }
  }

  async refresh(message?: string): Promise<void> {
    try {
      this.status = await this.api.status();
      if (message) this.announce(message, 'ok');
    } catch (error) {
      this.announce(error instanceof ModRequestError ? error.message : 'Could not load the moderator status.', 'bad');
    }
    this.render();
  }

  /** Runs one moderator action, reports its outcome and refreshes. Never retried automatically. */
  private async act(button: HTMLButtonElement | null, work: () => Promise<string>, tone: (message: string) => Tone = () => 'ok'): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.dialog.dataset.busy = '1';
    if (button) button.disabled = true;
    this.announce('Working…');
    try {
      const message = await work();
      await this.refresh();
      this.announce(message, tone(message));
    } catch (error) {
      this.announce(error instanceof ModRequestError ? error.message : 'The action failed. Nothing was changed by this panel; refresh to check.', 'bad');
      if (button) button.disabled = false;
    } finally {
      this.busy = false;
      delete this.dialog.dataset.busy;
    }
  }

  private render(): void {
    const status = this.status;
    if (!status) {
      this.body.replaceChildren(h('p', { class: 'mod-hint', text: 'Loading moderator status…' }));
      return;
    }
    const views: Record<TabId, () => HTMLElement[]> = {
      today: () => this.todayTab(status),
      queue: () => this.queueTab(status),
      import: () => this.importTab(status),
      rankings: () => this.rankingsTab(status),
      health: () => this.healthTab(status),
    };
    const hadFocus = this.body.contains(document.activeElement);
    this.body.replaceChildren(...views[this.tab]());
    if (hadFocus) this.body.focus();
  }

  // ------------------------------------------------------------ today

  private publicationOutcome(outcome: ModPublishResponse): string {
    const r = outcome.result;
    const detail = r.detail ? ` (${r.detail})` : '';
    switch (r.status) {
      case 'published':
        return `Posted ${r.postId ?? ''}${detail}.`;
      case 'existing':
        return `Already posted: ${r.postId ?? ''}. No new post was created.`;
      case 'adopted':
        return `Recorded ${r.postId ?? ''} as the canonical post. No new post was created.`;
      case 'no-content':
        return `No approved challenge for ${r.dayKey}. Nothing was posted or invented.`;
      case 'reconcile-required':
        return `Still uncertain${detail}. Nothing was posted again.`;
      default:
        return `${r.status}${detail}. ${r.created ? 'Reddit was called once.' : 'Nothing was posted.'}`;
    }
  }

  private dayCard(view: ModDayView, status: ModStatus): HTMLElement {
    const c = view.competition;
    const pub: PublicationView | null = view.publication;
    const title = c.title ? `Daily #${c.dailyNumber ?? '?'} · ${c.title}` : 'No challenge frozen for this day';
    const card = h(
      'article',
      { class: 'mod-card', data: { uncertain: String(view.uncertain) }, attrs: { 'aria-labelledby': `mod-day-${view.dayKey}` } },
      h('h3', { id: `mod-day-${view.dayKey}`, text: `${dayLabel(view.dayKey, status.today)}: ${title}` }),
      dl([
        ['Competition', chip(c.state, c.state === 'VOID' ? 'bad' : c.state === 'OPEN' ? 'ok' : 'info')],
        ['Publication', pub ? h('span', {}, chip(pub.state, PUBLICATION_TONE[pub.state]), ` since ${timeOf(pub.lastTransitionAt)}`) : 'No publication record'],
        ['Canonical post', view.post ? h('span', {}, postLink(view.post.postId), view.post.removed ? chip('removed', 'bad') : null) : 'None'],
        ['Duplicates', pub && pub.duplicates.length ? h('span', {}, ...pub.duplicates.flatMap((id, i) => [i ? ', ' : '', postLink(id)])) : 'None'],
        ['Last error', pub?.error ?? 'None'],
        ...(c.voidReason ? ([['Void reason (shown to players)', c.voidReason]] as [string, Child][]) : []),
      ])
    );
    if (view.uncertain || pub?.state === 'REMOVED') card.append(this.recovery(view, status));
    return card;
  }

  /** Recovery for an uncertain or removed publication: read-only check, adopt, explicit retry. */
  private recovery(view: ModDayView, status: ModStatus): HTMLElement {
    const removed = view.publication?.state === 'REMOVED';
    const isToday = view.dayKey === status.today;
    const box = h(
      'div',
      { class: 'mod-alert', role: 'alert' },
      h(
        'p',
        { class: 'mod-alert-title' },
        icon('alert'),
        h('strong', {
          text: removed
            ? 'The canonical post was removed. Nothing will repost it automatically.'
            : `Uncertain publication: Reddit may or may not have created the post.${view.needsModerator ? ' Automatic checks have stopped; a moderator must decide.' : ''}`,
        })
      )
    );
    if (!removed) {
      const check = h('button', { class: 'btn', onClick: () => void this.act(check, async () => this.publicationOutcome(await this.api.reconcile(view.dayKey, 'reconcile'))) }, icon('refresh'), h('span', { text: 'Check Reddit again (read-only)' }));
      box.append(h('div', { class: 'mod-actions' }, check));
    }
    const postInput = h('input', { attrs: { type: 'text', inputmode: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 't3_abc123' } });
    const adopt = h('button', { class: 'btn', type: 'submit' }, icon('check'), h('span', { text: 'Adopt this post' }));
    const adoptForm = h('form', { class: 'mod-inline-form' }, field('Post ID to adopt as canonical', postInput, 'It must be live and carry this day’s exact challenge.'), adopt);
    adoptForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const postId = postInput.value.trim();
      if (!postId) {
        this.announce('Enter the post ID to adopt.', 'bad');
        postInput.focus();
        return;
      }
      void this.act(adopt, async () => this.publicationOutcome(await this.api.reconcile(view.dayKey, 'adopt', postId)));
    });
    box.append(adoptForm);
    if (isToday) {
      const confirm = h('input', { attrs: { type: 'checkbox' } });
      const retry = h('button', { class: 'btn mod-danger', type: 'button' }, icon('alert'), h('span', { text: removed ? 'Create a replacement post' : 'Create the post again' }));
      retry.disabled = true;
      confirm.addEventListener('change', () => {
        retry.disabled = !confirm.checked;
      });
      retry.addEventListener('click', () => void this.act(retry, async () => this.publicationOutcome(await this.api.reconcile(view.dayKey, 'retry-create'))));
      box.append(
        h(
          'fieldset',
          { class: 'mod-confirm' },
          h('legend', { text: removed ? 'Authorized replacement' : 'Explicit retry' }),
          h(
            'label',
            { class: 'choice' },
            confirm,
            h('span', {
              text: removed
                ? 'I authorize a replacement post for the same frozen challenge. The removed post stays recorded.'
                : 'I understand this can create a second, duplicate post if the first attempt did succeed.',
            })
          ),
          retry
        )
      );
    }
    return box;
  }

  /**
   * The guided path to a live daily when today has no approved challenge:
   * launch day, prepare from templates, review and approve today's exact
   * hash, create the post. Works while automatic posting is paused.
   */
  private guideSection(status: ModStatus): HTMLElement | null {
    const today = status.days[1];
    const slot = status.week[0];
    if (!today || !slot) return null;
    const state = today.publication?.state;
    if (state === 'PUBLISHED' || state === 'REMOVED' || today.uncertain || slot.frozenChallengeId) return null;

    const launchDay = status.settings.launchDay;
    const launchOk = launchDay !== null && launchDay <= status.today;
    const approved = slot.entry?.state === 'APPROVED' ? slot.entry : null;
    const draft = slot.candidates.find((candidate) => candidate.state === 'VALIDATED') ?? null;
    const prepared = approved !== null || draft !== null;
    type Step = { title: string; done: boolean; body: Child[] };

    const setLaunch = h(
      'button',
      {
        class: 'btn',
        onClick: () =>
          void this.act(setLaunch, async () => {
            await this.api.settings({ launchDay: status.today });
            return `Launch day set to today (${status.today}): today is Daily #1.`;
          }),
      },
      icon('calendar'),
      h('span', { text: 'Set the launch day to today' })
    );
    const prepare = h(
      'button',
      {
        class: 'btn btn-primary',
        data: { testid: 'mod-guide-prepare' },
        onClick: () =>
          void this.act(prepare, async () => {
            const { results } = await this.api.prepare({});
            const count = (kind: string): number => results.filter((r) => r.status === kind).length;
            const first = results[0];
            const todayNote = first && first.status === 'skipped' ? ` Today was skipped: ${first.detail ?? 'not available'}.` : '';
            return `Prepared ${results.length} days: ${count('imported')} new, ${count('existing')} already prepared, ${count('skipped')} skipped, ${count('failed')} failed.${todayNote} Nothing is approved yet.`;
          }),
      },
      icon('log'),
      h('span', { text: 'Prepare the next 7 days' })
    );
    prepare.disabled = launchDay !== null && launchDay > status.today;
    const review = h('div', { class: 'mod-guide-review' });
    if (!approved && draft) void this.fillReview(review, draft.contentHash, slot);
    const create = h(
      'button',
      {
        class: 'btn btn-primary',
        data: { testid: 'mod-guide-create' },
        onClick: () => void this.act(create, async () => this.publicationOutcome(await this.api.ensure(status.today))),
      },
      icon('play'),
      h('span', { text: "Create today's post" })
    );
    create.disabled = approved === null;

    const steps: Step[] = [
      {
        title: 'Launch day',
        done: launchOk,
        body: launchOk
          ? [h('p', { text: `Launch day ${launchDay}: today is Daily #${slot.dailyNumber ?? '?'}.` })]
          : [
              h('p', {
                text:
                  launchDay === null
                    ? 'No launch day is set. Setting it to today makes today Daily #1 and keeps numbers stable when you prepare more days.'
                    : `The launch day (${launchDay}) is after today, so today cannot be prepared. Set it to today to post today.`,
              }),
              h('div', { class: 'mod-actions' }, setLaunch),
            ],
      },
      {
        title: 'Prepare the next 7 days',
        done: prepared,
        body: [
          h('p', { text: 'Builds today and the next six days from the reviewed templates, then validates and simulates each one. Nothing is approved for you.' }),
          h('div', { class: 'mod-actions' }, prepare),
        ],
      },
      {
        title: "Review and approve today's challenge",
        done: approved !== null,
        body: approved
          ? [h('p', {}, chip('APPROVED', 'ok'), ` ${approved.title} · `, hashCode(approved.contentHash))]
          : draft
            ? [h('p', { class: 'mod-hint', text: "Check the map and the report, then approve this exact hash. Any later edit makes a new hash that needs its own approval." }), review]
            : [h('p', { class: 'mod-hint', text: "Prepare first; today's draft appears here for review." })],
      },
      {
        title: "Create today's post",
        done: false,
        body: [
          h('p', { class: 'mod-hint', text: 'Posts once, as the app, even while automatic posting is paused. Safe to repeat.' }),
          h('div', { class: 'mod-actions' }, create),
        ],
      },
    ];
    const current = steps.findIndex((step) => !step.done);
    return h(
      'section',
      { class: 'mod-section mod-guide', attrs: { 'aria-labelledby': 'mod-guide-title' }, data: { testid: 'mod-guide' } },
      h('h3', { id: 'mod-guide-title', text: "Get today's daily live" }),
      h('p', { class: 'mod-hint', text: 'Today has no approved challenge yet. Follow these steps; each one is explicit and safe to repeat.' }),
      h(
        'ol',
        { class: 'mod-steps' },
        ...steps.map((step, i) =>
          h(
            'li',
            { class: 'mod-step', data: { state: step.done ? 'done' : i === current ? 'current' : 'waiting' }, attrs: i === current ? { 'aria-current': 'step' } : {} },
            h('h4', {}, h('span', { class: 'mod-step-num', text: String(i + 1) }), h('span', { text: step.title }), step.done ? chip('Done', 'ok') : i === current ? chip('Next', 'warn') : null),
            ...step.body
          )
        )
      )
    );
  }

  private todayTab(status: ModStatus): HTMLElement[] {
    const [yesterday, today] = status.days;
    const sections: HTMLElement[] = [];
    const guide = this.guideSection(status);
    if (guide) sections.push(guide);
    if (today) {
      const published = today.publication?.state === 'PUBLISHED';
      const create = h('button', { class: 'btn btn-primary', onClick: () => void this.act(create, async () => this.publicationOutcome(await this.api.ensure(status.today))) }, icon('play'), h('span', { text: "Create today's missing post" }));
      create.disabled = published;
      sections.push(
        h(
          'section',
          { class: 'mod-section' },
          h('h3', { class: 'sr-only', text: 'Today' }),
          this.dayCard(today, status),
          h(
            'div',
            { class: 'mod-actions' },
            create,
            h('p', { class: 'mod-hint', text: published ? "Today's post exists." : 'Safe to repeat: it never posts twice and never posts while an attempt is uncertain. Works while automatic posting is paused.' })
          )
        )
      );
    }
    if (yesterday && (yesterday.publication || yesterday.competition.challengeId)) {
      sections.push(h('section', { class: 'mod-section' }, this.dayCard(yesterday, status)));
    }
    sections.push(this.settingsSection(status), this.voidSection(status));
    return sections;
  }

  private settingsSection(status: ModStatus): HTMLElement {
    const { publishingEnabled, launchDay } = status.settings;
    const toggle = h(
      'button',
      {
        class: publishingEnabled ? 'btn' : 'btn btn-primary',
        onClick: () =>
          void this.act(toggle, async () => {
            const result = await this.api.settings({ publishingEnabled: !publishingEnabled });
            return result.settings.publishingEnabled ? 'Automatic posting is on.' : 'Automatic posting is paused.';
          }),
      },
      icon(publishingEnabled ? 'pause' : 'play'),
      h('span', { text: publishingEnabled ? 'Pause automatic posting' : 'Enable automatic posting' })
    );
    const dayInput = h('input', { attrs: { type: 'date', value: launchDay ?? '', min: status.today } });
    const save = h('button', { class: 'btn', type: 'submit' }, icon('calendar'), h('span', { text: 'Save launch day' }));
    const form = h('form', { class: 'mod-inline-form' }, field('Launch day (Daily #1)', dayInput, 'Fixed once a daily on or after it has been published.'), save);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const value = dayInput.value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        this.announce('Choose a launch day.', 'bad');
        return;
      }
      void this.act(save, async () => {
        const result = await this.api.settings({ launchDay: value });
        return result.status === 'unchanged' ? 'The launch day was already set.' : `Launch day set to ${value}.`;
      });
    });
    return h(
      'section',
      { class: 'mod-section', attrs: { 'aria-labelledby': 'mod-settings-title' } },
      h('h3', { id: 'mod-settings-title', text: 'Automatic posting' }),
      dl([
        ['Status', chip(publishingEnabled ? 'ON' : 'PAUSED', publishingEnabled ? 'ok' : 'warn')],
        ['Launch day', launchDay ?? 'Not set'],
      ]),
      h('p', { class: 'mod-hint', text: 'Enabling needs a launch day and at least one approved day that has not been published yet.' }),
      h('div', { class: 'mod-actions' }, toggle),
      form
    );
  }

  private voidSection(status: ModStatus): HTMLElement {
    const frozen = status.days.filter((day) => day.competition.challengeId && day.competition.state !== 'VOID');
    const select = h('select', {}, ...frozen.map((day) => h('option', { attrs: { value: day.dayKey }, text: dayLabel(day.dayKey, status.today) })));
    const reason = h('textarea', { attrs: { rows: '2', maxlength: '200', required: 'true' } });
    const confirm = h('input', { attrs: { type: 'checkbox' } });
    const go = h('button', { class: 'btn mod-danger', type: 'submit' }, icon('flag'), h('span', { text: 'Void this competition' }));
    go.disabled = true;
    confirm.addEventListener('change', () => {
      go.disabled = !confirm.checked;
    });
    const form = h(
      'form',
      { class: 'mod-form' },
      field('Day', select),
      field('Reason (players see this)', reason, 'Ranked starts and submissions stop; accepted receipts are kept.'),
      h('label', { class: 'choice' }, confirm, h('span', { text: 'I understand voiding cannot be undone from this panel.' })),
      go
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.act(go, async () => {
        const result = await this.api.voidDay(select.value, reason.value);
        return result.status === 'voided' ? `Voided ${result.dayKey}.` : `${result.dayKey} was already void.`;
      });
    });
    return h(
      'section',
      { class: 'mod-section', attrs: { 'aria-labelledby': 'mod-void-title' } },
      h('h3', { id: 'mod-void-title', text: 'Void a competition' }),
      frozen.length > 0 ? form : h('p', { class: 'mod-hint', text: 'No open frozen competition to void.' })
    );
  }

  // ------------------------------------------------------------ queue

  private queueTab(status: ModStatus): HTMLElement[] {
    const banner = status.queueWarning
      ? h(
          'p',
          { class: 'mod-alert', role: 'alert' },
          icon('alert'),
          h('span', { text: 'Fewer than 3 approved future days. Prepare and approve more content; nothing is generated or recycled automatically.' })
        )
      : null;
    const rows = status.week.map((day) => this.queueRow(day, status));
    const out: HTMLElement[] = [];
    if (banner) out.push(banner);
    out.push(h('section', { class: 'mod-section', attrs: { 'aria-labelledby': 'mod-queue-title' } }, h('h3', { id: 'mod-queue-title', text: 'Next seven days' }), h('ol', { class: 'mod-queue' }, ...rows)));
    if (this.review) out.push(this.reviewSection(status));
    return out;
  }

  private queueRow(day: ModQueueDay, status: ModStatus): HTMLElement {
    const entry = day.entry;
    const state = entry
      ? chip(entry.state, entry.state === 'FROZEN' || entry.state === 'APPROVED' ? 'ok' : 'warn')
      : day.frozenChallengeId
        ? chip('FROZEN', 'ok')
        : chip('NO APPROVED CHALLENGE', 'warn');
    const review = h(
      'button',
      {
        class: 'btn',
        onClick: () => {
          this.review = { dayKey: day.dayKey, hash: entry?.contentHash ?? day.candidates[0]?.contentHash ?? null };
          this.render();
          this.body.querySelector<HTMLElement>('#mod-review-title')?.focus();
        },
      },
      h('span', { text: 'Review' })
    );
    return h(
      'li',
      { class: 'mod-queue-row', data: { day: day.dayKey } },
      h('div', { class: 'mod-queue-day' }, h('strong', { text: dayLabel(day.dayKey, status.today) }), day.dailyNumber !== null ? h('span', { text: ` · Daily #${day.dailyNumber}` }) : null),
      h(
        'div',
        { class: 'mod-queue-entry' },
        h('span', {}, state, ' ', entry ? h('span', { text: entry.title }) : day.frozenChallengeId ? h('span', { text: day.frozenChallengeId }) : null),
        entry ? hashCode(entry.contentHash) : null,
        entry?.approvedBy ? h('span', { class: 'mod-hint', text: `Approved by ${entry.approvedBy} at ${timeOf(entry.approvedAt)}` }) : null,
        day.frozenChallengeId ? h('span', { class: 'mod-hint', text: 'Frozen: can no longer be edited.' }) : null,
        day.candidates.length ? h('span', { class: 'mod-hint', text: `${day.candidates.length} other import${day.candidates.length === 1 ? '' : 's'} for this day` }) : null
      ),
      entry || day.candidates.length ? review : null
    );
  }

  private reviewSection(status: ModStatus): HTMLElement {
    const target = this.review;
    const day = status.week.find((d) => d.dayKey === target?.dayKey) ?? null;
    const options: { hash: string; label: string }[] = [];
    if (day?.entry) options.push({ hash: day.entry.contentHash, label: `${day.entry.title} (${day.entry.state})` });
    for (const candidate of day?.candidates ?? []) options.push({ hash: candidate.contentHash, label: `${candidate.title} (${candidate.state})` });
    const section = h(
      'section',
      { class: 'mod-section mod-review', attrs: { 'aria-labelledby': 'mod-review-title' } },
      h('h3', { id: 'mod-review-title', text: `Review ${target ? dayLabel(target.dayKey, status.today) : ''}`, attrs: { tabindex: '-1' } })
    );
    if (options.length > 1) {
      section.append(
        h(
          'div',
          { class: 'mod-actions', role: 'group', label: 'Content for this day' },
          ...options.map((option) =>
            h('button', {
              class: option.hash === target?.hash ? 'btn btn-chip-active' : 'btn',
              text: option.label,
              attrs: { 'aria-pressed': String(option.hash === target?.hash) },
              onClick: () => {
                if (this.review) this.review.hash = option.hash;
                this.render();
              },
            })
          )
        )
      );
    }
    const holder = h('div', { class: 'mod-review-body' }, h('p', { class: 'mod-hint', text: 'Loading content…' }));
    section.append(holder);
    if (target?.hash && day) void this.fillReview(holder, target.hash, day);
    else holder.replaceChildren(h('p', { class: 'mod-hint', text: 'Nothing imported for this day yet. Use Import.' }));
    return section;
  }

  private async fillReview(holder: HTMLElement, hash: string, day: ModQueueDay): Promise<void> {
    let view: ContentView;
    try {
      view = await this.api.content(hash);
    } catch (error) {
      holder.replaceChildren(h('p', { class: 'mod-hint', text: error instanceof ModRequestError ? error.message : 'Could not load that content.' }));
      return;
    }
    const canvas = h('canvas', { class: 'map-preview mod-preview', role: 'img', label: describeMap(view.manifest) });
    drawMapPreview(canvas, view.manifest, 264, { showStart: true, showCosts: true });
    const queued = day.entry?.contentHash === hash;
    const canApprove = view.state === 'VALIDATED' && day.frozenChallengeId === null && view.report?.ok === true;
    const approve = h(
      'button',
      {
        class: 'btn btn-primary',
        onClick: () =>
          void this.act(approve, async () => {
            const result = await this.api.approve(day.dayKey, hash);
            return result.status === 'replaced'
              ? `Replaced ${day.dayKey}'s approved challenge. The old hash is back to VALIDATED.`
              : `Approved exactly ${hash.slice(0, 12)}… for ${day.dayKey}.`;
          }),
      },
      icon('check'),
      h('span', { text: day.entry && !queued ? 'Replace the approved challenge with this hash' : `Approve this exact hash for ${day.dayKey}` })
    );
    const note = queued
      ? view.state === 'FROZEN'
        ? 'Frozen for publication; it can no longer change.'
        : 'This is the approved challenge for the day.'
      : view.state === 'DRAFT'
        ? 'Failed validation: fix the manifest and import it again (a new hash).'
        : day.frozenChallengeId
          ? 'The day is frozen; it can no longer be edited.'
          : 'Approval binds this exact hash. Any edit makes a new hash that needs its own approval.';
    holder.replaceChildren(
      h(
        'div',
        { class: 'mod-review-grid' },
        h('figure', { class: 'mod-figure' }, canvas, h('figcaption', { text: view.manifest.title })),
        h(
          'div',
          {},
          h('p', {}, chip(view.state, view.state === 'DRAFT' ? 'bad' : 'ok'), h('span', { class: 'mod-hint', text: ` ${note}` })),
          manifestFacts(view.manifest, hash),
          canApprove ? h('div', { class: 'mod-actions' }, approve) : null
        )
      ),
      reportView(view.report)
    );
  }

  // ------------------------------------------------------------ import

  private importTab(status: ModStatus): HTMLElement[] {
    const text = h('textarea', { class: 'mod-json', attrs: { rows: '10', spellcheck: 'false', autocomplete: 'off' } });
    const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('check'), h('span', { text: 'Validate and import' }));
    const form = h('form', { class: 'mod-form' }, field('Manifest JSON', text, 'Paste one daily manifest. It is validated, simulated and stored by its exact hash; nothing is approved.'), submit);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      let manifest: unknown;
      try {
        manifest = JSON.parse(text.value);
      } catch (error) {
        this.announce(`That is not valid JSON: ${error instanceof Error ? error.message : 'parse error'}`, 'bad');
        text.focus();
        return;
      }
      void this.act(submit, async () => {
        const result = await this.api.importManifest(manifest);
        const dayKey = (manifest as { dayKey?: string }).dayKey ?? '';
        this.importResult = h(
          'div',
          { class: 'mod-card', data: { testid: 'mod-import-result' } },
          h('h4', { text: `Imported for ${dayKey}` }),
          h('p', {}, chip(result.state, result.state === 'VALIDATED' ? 'ok' : 'bad')),
          dl([['Exact hash', hashCode(result.contentHash)]]),
          reportView(result.report),
          h(
            'div',
            { class: 'mod-actions' },
            h('button', {
              class: 'btn',
              text: 'Review and approve in the queue',
              onClick: () => {
                this.review = { dayKey, hash: result.contentHash };
                this.select('queue');
              },
            })
          )
        );
        return result.state === 'VALIDATED' ? 'Imported and validated. Approve it in the queue.' : 'Imported as a draft: it failed validation (see the report).';
      }, (message) => (message.startsWith('Imported as a draft') ? 'warn' : 'ok'));
    });
    const sections: HTMLElement[] = [h('section', { class: 'mod-section', attrs: { 'aria-labelledby': 'mod-import-title' } }, h('h3', { id: 'mod-import-title', text: 'Import a manifest' }), form, this.importResult)];
    if (status.bundled > 0) {
      const bundled = h(
        'button',
        {
          class: 'btn',
          onClick: () =>
            void this.act(bundled, async () => {
              const { results } = await this.api.importBundled();
              const ok = results.filter((r) => r.state === 'VALIDATED').length;
              return `Imported ${ok} of ${results.length} reviewed drafts as VALIDATED. Approve each day's exact hash in the queue.`;
            }),
        },
        icon('log'),
        h('span', { text: `Import the ${status.bundled} reviewed launch drafts` })
      );
      sections.push(h('section', { class: 'mod-section' }, h('h3', { text: 'Reviewed launch drafts' }), h('p', { class: 'mod-hint', text: 'They arrive as VALIDATED; nothing is approved until you approve each exact hash.' }), bundled));
    }
    sections.push(this.importsList(status.imports));
    return sections;
  }

  private importsList(imports: ContentSummary[]): HTMLElement {
    return h(
      'section',
      { class: 'mod-section', attrs: { 'aria-labelledby': 'mod-imports-title' } },
      h('h3', { id: 'mod-imports-title', text: 'Recent imports' }),
      imports.length === 0
        ? h('p', { class: 'mod-hint', text: 'Nothing imported for upcoming days yet.' })
        : h(
            'ul',
            { class: 'mod-list' },
            ...imports.map((item) =>
              h(
                'li',
                {},
                h('span', {}, chip(item.state, item.state === 'DRAFT' ? 'bad' : 'ok'), ` ${item.dayKey} · ${item.title}`),
                h('span', { class: 'mod-hint', text: `${item.errors} errors, ${item.warnings} warnings · ${item.contentHash.slice(0, 12)}…` }),
                h('button', {
                  class: 'btn',
                  text: 'Review',
                  onClick: () => {
                    this.review = { dayKey: item.dayKey, hash: item.contentHash };
                    this.select('queue');
                  },
                })
              )
            )
          )
    );
  }

  // ------------------------------------------------------------ rankings

  private rankingsTab(status: ModStatus): HTMLElement[] {
    const day = this.rankingsDay ?? status.today;
    const select = h(
      'select',
      {},
      ...Array.from({ length: 7 }, (_, i) => addDays(status.today, -i)).map((d) =>
        h('option', { attrs: { value: d, ...(d === day ? { selected: 'true' } : {}) }, text: dayLabel(d, status.today) })
      )
    );
    select.addEventListener('change', () => {
      this.rankingsDay = select.value;
      this.rankingsPage = 1;
      this.render();
    });
    const holder = h('div', {}, h('p', { class: 'mod-hint', text: 'Loading rankings…' }));
    void this.fillRankings(holder, day);
    return [
      h(
        'section',
        { class: 'mod-section', attrs: { 'aria-labelledby': 'mod-rank-title' } },
        h('h3', { id: 'mod-rank-title', text: 'Rankings (moderators only)' }),
        h('p', { class: 'mod-hint', text: 'Player IDs and exclusion reasons are visible only here. Players are never labelled publicly.' }),
        field('Day', select),
        holder
      ),
    ];
  }

  private async fillRankings(holder: HTMLElement, day: DayKey): Promise<void> {
    let data: ModRankingsResponse;
    try {
      data = await this.api.rankings(day, this.rankingsPage);
    } catch (error) {
      holder.replaceChildren(h('p', { class: 'mod-hint', text: error instanceof ModRequestError ? error.message : 'Could not load rankings.' }));
      return;
    }
    const form = h('div', { class: 'mod-moderate' });
    const moderate = (userId: string, name: string, restore: boolean): void => {
      const reason = h('textarea', { attrs: { rows: '2', maxlength: '200' } });
      const go = h('button', { class: restore ? 'btn' : 'btn mod-danger', type: 'submit' }, icon(restore ? 'check' : 'flag'), h('span', { text: restore ? 'Restore player' : 'Exclude player' }));
      const cancel = h('button', { class: 'btn btn-quiet', text: 'Cancel', onClick: () => form.replaceChildren() });
      const f = h(
        'form',
        { class: 'mod-form' },
        h('h4', { text: `${restore ? 'Restore' : 'Exclude'} ${name} for ${day}` }),
        field('Reason (required, never shown to players)', reason),
        h('div', { class: 'mod-actions' }, go, cancel)
      );
      f.addEventListener('submit', (event) => {
        event.preventDefault();
        void this.act(go, async () => {
          const result = await this.api.moderate(day, userId, reason.value, restore);
          return `${name}: ${result.status.replace('-', ' ')}${result.score !== null ? ` (best ${result.score})` : ''}. Reference ${result.playerRef}.`;
        });
      });
      form.replaceChildren(f);
      reason.focus();
    };
    const rows = data.rows.map((row) =>
      h(
        'tr',
        {},
        h('td', { text: String(row.rank) }),
        h('th', { attrs: { scope: 'row' }, text: row.displayName }),
        h('td', { text: String(row.score) }),
        h('td', {}, h('code', { text: row.playerRef })),
        h('td', {}, h('button', { class: 'btn', text: 'Exclude…', onClick: () => moderate(row.userId, row.displayName, false) }))
      )
    );
    const excluded = data.excluded.map((row) =>
      h(
        'tr',
        {},
        h('th', { attrs: { scope: 'row' }, text: row.displayName }),
        h('td', { text: row.score === null ? '—' : String(row.score) }),
        h('td', { text: row.reason }),
        h('td', { text: row.restoredAt ? `Restored ${timeOf(row.restoredAt)}` : `Excluded ${timeOf(row.excludedAt)}` }),
        h('td', {}, row.restoredAt ? null : h('button', { class: 'btn', text: 'Restore…', onClick: () => moderate(row.userId, row.displayName, true) }))
      )
    );
    const table = (caption: string, head: string[], body: HTMLElement[]): HTMLElement =>
      h(
        'div',
        { class: 'mod-table-wrap' },
        h('table', { class: 'mod-table' }, h('caption', { text: caption }), h('thead', {}, h('tr', {}, ...head.map((t) => h('th', { attrs: { scope: 'col' }, text: t })))), h('tbody', {}, ...body))
      );
    const pager =
      data.pages > 1
        ? h(
            'div',
            { class: 'mod-actions' },
            h('button', { class: 'btn', text: 'Previous page', onClick: () => { this.rankingsPage = Math.max(1, this.rankingsPage - 1); this.render(); } }),
            h('span', { text: `Page ${data.page} of ${data.pages}` }),
            h('button', { class: 'btn', text: 'Next page', onClick: () => { this.rankingsPage = Math.min(data.pages, this.rankingsPage + 1); this.render(); } })
          )
        : null;
    holder.replaceChildren(
      h('p', { text: `${data.participants} ranked player${data.participants === 1 ? '' : 's'}` }),
      rows.length ? table('Ranked players', ['Rank', 'Player', 'Best', 'Reference', 'Action'], rows) : h('p', { class: 'mod-hint', text: 'No ranked players for this day.' }),
      pager ?? '',
      excluded.length ? table('Exclusions', ['Player', 'Best', 'Reason', 'Status', 'Action'], excluded) : '',
      form
    );
  }

  // ------------------------------------------------------------ health

  private healthTab(status: ModStatus): HTMLElement[] {
    const storage = status.storage.ok
      ? h('p', {}, chip('All jobs healthy', 'ok'))
      : h('p', { class: 'mod-alert', role: 'alert' }, icon('alert'), h('span', { text: `Failing: ${status.storage.failing.join(', ')}` }));
    const health = h(
      'div',
      { class: 'mod-table-wrap' },
      h(
        'table',
        { class: 'mod-table' },
        h('caption', { text: 'Last job runs' }),
        h('thead', {}, h('tr', {}, ...['Job', 'Status', 'Last run', 'Detail'].map((t) => h('th', { attrs: { scope: 'col' }, text: t })))),
        h(
          'tbody',
          {},
          ...status.health.map((entry) =>
            h('tr', {}, h('th', { attrs: { scope: 'row' }, text: entry.job }), h('td', {}, chip(entry.ok ? 'OK' : 'FAILING', entry.ok ? 'ok' : 'bad')), h('td', { text: timeOf(entry.at) }), h('td', { text: entry.detail }))
          )
        )
      )
    );
    const audit = h(
      'div',
      { class: 'mod-table-wrap' },
      h(
        'table',
        { class: 'mod-table' },
        h('caption', { text: 'Audit history (newest first, kept 90 days)' }),
        h('thead', {}, h('tr', {}, ...['When', 'Action', 'By', 'Day', 'Reason', 'Detail'].map((t) => h('th', { attrs: { scope: 'col' }, text: t })))),
        h(
          'tbody',
          {},
          ...status.audit.map((entry) =>
            h('tr', {}, h('td', { text: timeOf(entry.at) }), h('th', { attrs: { scope: 'row' }, text: entry.action }), h('td', { text: entry.actor }), h('td', { text: entry.dayKey ?? '—' }), h('td', { text: entry.reason }), h('td', { class: 'mod-detail', text: entry.detail }))
          )
        )
      )
    );
    return [
      h(
        'section',
        { class: 'mod-section', attrs: { 'aria-labelledby': 'mod-health-title' } },
        h('h3', { id: 'mod-health-title', text: 'Health' }),
        storage,
        dl([
          ['Queue', status.queueWarning ? chip('Fewer than 3 approved future days', 'warn') : chip('3 or more approved future days', 'ok')],
          ['Cleanup backlog', `${status.cleanup.backlog}${status.cleanup.backlogCapped ? '+' : ''} expired record${status.cleanup.backlog === 1 ? '' : 's'} waiting`],
          ['Last cleanup pass', status.cleanup.inProgress ? 'In progress (resumes on the next run)' : timeOf(status.cleanup.lastCompletedAt)],
          ['Server time', timeOf(status.serverNow)],
        ]),
        status.health.length ? health : h('p', { class: 'mod-hint', text: 'No job has run yet.' })
      ),
      h('section', { class: 'mod-section', attrs: { 'aria-labelledby': 'mod-audit-title' } }, h('h3', { id: 'mod-audit-title', text: 'Audit' }), status.audit.length ? audit : h('p', { class: 'mod-hint', text: 'No moderator actions yet.' })),
    ];
  }
}

let openPanel: ModeratorPanel | null = null;

/** Opens (or focuses) the moderator tools. */
export const openModeratorPanel = (options: PanelOptions = {}): ModeratorPanel => {
  if (openPanel?.dialog.open) {
    openPanel.dialog.focus();
    return openPanel;
  }
  openPanel = new ModeratorPanel(options);
  return openPanel;
};
