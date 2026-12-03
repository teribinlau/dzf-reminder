import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { COMPLETION_NOTE_MAX, askConfirm, useStore } from '../lib/store';
import { useOccurrences, useSelected } from '../lib/useData';
import { hasSubmitted, missingSubmitters, resolveAssignees, teamName } from '../lib/occurrences';
import { beforeLabel, dateLabel, hm, relativeLabel, repeatLabel, whenLabel } from '../lib/format';
import { localYmd } from '../lib/recurrence';
import { linkTitle, parseLinks } from '../lib/links';
import { reminderNotes, reminderTitle } from '../lib/reminderText';
import { openExternal } from '../lib/tauri';
import { saveFileAndTell } from '../lib/download';
import type { Submission } from '../lib/types';
import { Avatar } from './Avatar';
import { IconChat, IconCheck, IconDownload, IconEdit, IconExternal, IconPaperclip, IconTrash, IconUpload, IconX } from './Icons';
import { FileGallery } from './FileGallery';
import { FileTray } from './FileTray';


export function DetailPanel() {
  const { t } = useTranslation();
  const now = new Date();
  const from = useMemo(() => new Date(now.getTime() - 30 * 86400000), [now.getDate()]); // eslint-disable-line react-hooks/exhaustive-deps
  const to = useMemo(() => new Date(now.getTime() + 60 * 86400000), [now.getDate()]); // eslint-disable-line react-hooks/exhaustive-deps
  const occs = useOccurrences(from, to, false, true);
  const o = useSelected(occs);
  const teams = useStore((s) => s.teams);
  const profiles = useStore((s) => s.profiles);
  const assignees = useStore((s) => s.assignees);
  const memberships = useStore((s) => s.memberships);
  const completions = useStore((s) => s.completions);
  const me = useStore((s) => s.me);
  const session = useStore((s) => s.session);
  const lang = useStore((s) => s.settings.lang);
  const requestComplete = useStore((s) => s.requestComplete);
  const uncomplete = useStore((s) => s.uncomplete);
  const snooze = useStore((s) => s.snooze);
  const openEdit = useStore((s) => s.openEdit);
  const deleteReminder = useStore((s) => s.deleteReminder);
  const uploadSubmission = useStore((s) => s.uploadSubmission);
  const deleteSubmission = useStore((s) => s.deleteSubmission);
  const uploading = useStore((s) => s.uploading);
  const uploadProgress = useStore((s) => s.uploadProgress);
  const complete = useStore((s) => s.complete);
  const attachments = useStore((s) => s.attachments);
  const attachFiles = useStore((s) => s.attachFiles);
  const deleteAttachment = useStore((s) => s.deleteAttachment);
  const repo = useStore((s) => s.repo);
  const pushToast = useStore((s) => s.pushToast);
  const select = useStore((s) => s.select);
  const mobileOpen = useStore((s) => s.mobileDetailOpen);

  const completeInput = useRef<HTMLInputElement>(null);
  const moreInput = useRef<HTMLInputElement>(null);
  const attInput = useRef<HTMLInputElement>(null);
  // 要交的文件先放进托盘，确认后再上传 —— 可以分几次加（先拍一张、再从相册挑几张、再加个 PDF）
  const [stash, setStash] = useState<File[]>([]);
  const [stashMode, setStashMode] = useState<'complete' | 'more' | null>(null);
  // 完成时的留言：「留言并完成」的输入框，附文件完成的托盘里也用同一份
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const oKey = o?.key;
  useEffect(() => {
    setStash([]);
    setStashMode(null);
    setNoteOpen(false);
    setNote('');
  }, [oKey]);
  // 完成了（自己点的，或者工位选完人）就收起输入框；工位选人时取消的话留言还在框里
  const doneNow = !!o?.completion;
  useEffect(() => {
    if (doneNow) {
      setNoteOpen(false);
      setNote('');
    }
  }, [doneNow]);
  const [zipping, setZipping] = useState(false);

  if (!o) {
    return (
      <aside className={`detail ${mobileOpen ? 'open' : ''}`}>
        <div className="hint">{t('detail.selectHint')}</div>
      </aside>
    );
  }
  const r = o.reminder;
  const title = reminderTitle(r, lang);
  const notes = reminderNotes(r, lang);
  const team = teams.find((x) => x.id === r.team_id);
  const color = team?.color ?? 'var(--ink)';
  const { people, teams: assignedTeams } = resolveAssignees(r, assignees, profiles, teams, memberships);
  const creator = profiles.find((p) => p.id === r.created_by);
  const canEdit = me && (me.id === r.created_by || me.role === 'admin');
  const rel = relativeLabel(o.at);
  const links = parseLinks(r.link).filter((l) => l.url);
  const history = completions
    .filter((c) => c.reminder_id === r.id)
    .sort((a, b) => new Date(b.occurrence_at).getTime() - new Date(a.occurrence_at).getTime())
    .slice(0, 6);
  // 重复提醒：补上最近几次「未完成」的记录
  const missed = r.rrule
    ? occs.filter((x) => x.reminder.id === r.id && x.at < now && !x.completion && x.key !== o.key).slice(-3)
    : [];
  const rows = [
    ...history.map((c) => ({ key: c.id, at: new Date(c.occurrence_at), ok: true, who: c.completed_by_name || profiles.find((p) => p.id === c.completed_by)?.name || '', time: hm(new Date(c.completed_at)), note: c.note ?? '' })),
    ...missed.map((x) => ({ key: x.key, at: x.at, ok: false, who: '', time: '', note: '' })),
  ]
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, 6);
  const assigneeLabel = assignedTeams.length
    ? assignedTeams.map((tm) => t('detail.wholeTeam', { team: teamName(tm, lang) })).join(' · ')
    : t('detail.people', { n: people.length });

  // 回传文件
  const showSubmissions = r.require_upload || o.submissions.length > 0;
  const mine = session ? hasSubmitted(o, session.userId) : false;
  const missing = r.require_upload && r.completion_mode === 'each' ? missingSubmitters(o, people) : [];
  const subName = (s: Submission) => s.uploaded_by_name || profiles.find((p) => p.id === s.uploaded_by)?.name || '';
  const canDeleteSub = (s: Submission) => !!me && (s.uploaded_by === me.id || me.role === 'admin' || r.created_by === me.id);

  // 第一次选文件必须在按钮的点击里直接弹（iPhone Safari 不允许别处弹文件选择），选完进托盘
  const takeFiles = (input: HTMLInputElement | null, mode: 'complete' | 'more') => {
    const files = Array.from(input?.files ?? []);
    if (input) input.value = '';
    if (!files.length) return;
    const seen = new Set(stash.map((f) => `${f.name}|${f.size}`));
    setStash([...stash, ...files.filter((f) => !seen.has(`${f.name}|${f.size}`))]);
    setStashMode(mode);
  };
  const clearStash = () => {
    setStash([]);
    setStashMode(null);
  };
  const submitStash = async () => {
    if (!stash.length) return;
    // 工位模式：先选是谁，文件交给选人弹窗一起传（已完成的话只是多传一份）
    const withNote = stashMode === 'complete' ? note : undefined;
    if (me?.is_station) {
      requestComplete(o, stash, withNote);
      clearStash();
      return;
    }
    const ok = stashMode === 'complete' ? await complete(o, undefined, stash, withNote) : await uploadSubmission(o, stash);
    if (ok) clearStash(); // 没传成功就留在托盘里，可以直接再点一次
  };
  const submitNote = () => {
    const text = note.trim();
    if (!text) return;
    requestComplete(o, undefined, text);
  };
  // Ctrl / ⌘ + Enter 提交；Esc 只收起输入框（不关详情）
  const noteKeys = (e: React.KeyboardEvent<HTMLTextAreaElement>, submit: () => void, close?: () => void) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape' && close) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  const onAttFiles = async () => {
    const files = Array.from(attInput.current?.files ?? []);
    if (attInput.current) attInput.current.value = '';
    if (!files.length) return;
    if (!navigator.onLine) {
      pushToast({ title: t('errors.needOnline'), body: '', kind: 'error' });
      return;
    }
    const failed = await attachFiles(r.id, files);
    if (failed.length) pushToast({ title: t('errors.attachFailed', { count: failed.length }), body: failed.join('、'), kind: 'error' });
  };
  const atts = attachments.filter((a) => a.reminder_id === r.id);
  const progressLabel = uploadProgress ? t('files.uploadingN', uploadProgress) : t('actions.uploading');
  const downloadAll = async () => {
    setZipping(true);
    try {
      const { default: JSZip } = await import('jszip');
      const zip = new JSZip();
      const used = new Set<string>();
      for (const s of o.submissions) {
        const res = await fetch(await repo.submissionUrl(s));
        if (!res.ok) throw new Error(`${res.status} ${s.file_name}`);
        const who = subName(s).replace(/[\\/:*?"<>|]/g, '_');
        let name = who ? `${who}_${s.file_name}` : s.file_name;
        let i = 2;
        while (used.has(name)) name = `${i++}_${name}`;
        used.add(name);
        zip.file(name, await res.blob());
      }
      const blob = await zip.generateAsync({ type: 'blob' });
      await saveFileAndTell(blob, `${title.slice(0, 40)}_${localYmd(o.at)}.zip`);
    } catch (e) {
      pushToast({ title: t('errors.downloadFailed'), body: (e as Error).message, kind: 'error' });
    } finally {
      setZipping(false);
    }
  };

  return (
    <aside className={`detail ${mobileOpen ? 'open' : ''}`}>
      <div className="head">
        <span className="kicker">{t('detail.title')}</span>
        {canEdit && (
          <>
            <button className="icon-btn" aria-label={t('actions.edit')} onClick={() => openEdit(r.id)}>
              <IconEdit size={16} />
            </button>
            <button
              className="icon-btn"
              aria-label={t('actions.delete')}
              onClick={() => {
                void askConfirm({ body: t('actions.confirmDelete'), ok: t('actions.delete'), danger: true }).then((yes) => void (yes && deleteReminder(r.id)));
              }}
            >
              <IconTrash size={16} />
            </button>
          </>
        )}
        <button className="icon-btn" aria-label={t('actions.close')} onClick={() => select(null)}>
          <IconX size={16} />
        </button>
      </div>

      <div className="field" style={{ gap: 8 }}>
        <span className="label" style={{ color }}>
          {[teamName(team, lang), r.priority === 'high' ? t('priority.highLabel') : '', t(`visibility.${r.visibility}`), r.require_upload ? t('submit.badge') : ''].filter(Boolean).join(' · ')}
        </span>
        <h2>{title}</h2>
      </div>

      <div className="time-block">
        <span className="big">{hm(o.at)}</span>
        <div className="lines">
          {o.completion ? (
            <span className="ok">{t('actions.completed')} · {o.completion.completed_by_name || profiles.find((p) => p.id === o.completion!.completed_by)?.name}</span>
          ) : (
            <span className={rel.hot ? 'hot' : ''}>
              {whenLabel(o.at, false)} · {rel.text}
            </span>
          )}
          <span>
            {repeatLabel(r)} · {beforeLabel(r.remind_before_min)}
          </span>
          {r.overdue_repeat_min > 0 && <span>{t('form.overdueRepeat', { n: r.overdue_repeat_min })}</span>}
        </div>
      </div>
      {o.completion?.note && (
        <div className="done-note" aria-label={t('detail.noteLabel')}>
          <IconChat size={13} />
          <span>{o.completion.note}</span>
        </div>
      )}

      <div className="field" style={{ gap: 8 }}>
        <span className="kicker">{t('detail.assignees')}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span className="avatars" style={{ paddingLeft: 6 }}>
            {people.slice(0, 6).map((p) => (
              <Avatar key={p.id} p={p} />
            ))}
          </span>
          <span className="hint-text">
            {assigneeLabel} · {t(`completionMode.${r.completion_mode}`)}
          </span>
        </div>
      </div>

      {r.source === 'notion' && (
        <div className="sync-note">
          <span className="sync-badge">Notion</span>
          <span>{t('sync.notionHint')}</span>
        </div>
      )}

      {r.source === 'stock' && (
        <div className="sync-note stock">
          <span className="sync-badge">{t('stockAlert.badge')}</span>
          <span>{t('stockAlert.reminderHint')}</span>
          <button
            className="mini-btn on"
            id="dp-open-alerts"
            onClick={() => {
              const st = useStore.getState();
              st.select(null);
              st.setView('warehouse');
              st.setWhTab('alerts');
            }}
          >
            {t('stockAlert.open')}
          </button>
        </div>
      )}

      {notes && (
        <div className="field" style={{ gap: 6 }}>
          <span className="kicker">{t('detail.notes')}</span>
          <p style={{ whiteSpace: 'pre-line' }}>{notes}</p>
        </div>
      )}

      {links.length > 0 && (
        <div className="field" style={{ gap: 6 }}>
          <span className="kicker">{t('detail.links')}</span>
          <div className="links">
            {links.map((l, i) => (
              <a
                key={i}
                className="link-row"
                href={l.url}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => {
                  e.preventDefault();
                  void openExternal(l.url);
                }}
              >
                <IconExternal size={13} />
                <span className="link-title">{linkTitle(l)}</span>
                {l.label && <span className="link-host">{linkTitle({ label: '', url: l.url })}</span>}
              </a>
            ))}
          </div>
        </div>
      )}

      {atts.length > 0 && (
        <div className="field" style={{ gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="kicker grow">
              {t('detail.attachments')} · {atts.length}
            </span>
            {canEdit && (
              <button className="mini-btn" onClick={() => attInput.current?.click()} disabled={uploading}>
                <IconPaperclip size={12} />
                {uploading && !stashMode ? progressLabel : t('files.add')}
              </button>
            )}
          </div>
          <FileGallery
            bucket="attachments"
            items={atts}
            canDelete={() => !!canEdit}
            onDelete={(it) => {
              const a = atts.find((x) => x.id === it.id);
              if (a) void deleteAttachment(a);
            }}
          />
          <input ref={attInput} type="file" multiple hidden onChange={() => void onAttFiles()} />
        </div>
      )}

      {showSubmissions && (
        <div className="field" style={{ gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="kicker grow">
              {t('detail.submissions')}
              {o.submissions.length > 0 ? ` · ${o.submissions.length}` : ''}
            </span>
            {o.submissions.length > 0 && (
              <button className="mini-btn" onClick={() => void downloadAll()} disabled={zipping}>
                <IconDownload size={12} />
                {zipping ? t('detail.zipping') : t('detail.downloadAll')}
              </button>
            )}
            {(o.completion || mine || !r.require_upload) && !stashMode && (
              <button className="mini-btn" onClick={() => moreInput.current?.click()} disabled={uploading}>
                <IconUpload size={12} />
                {t('detail.uploadMore')}
              </button>
            )}
          </div>
          {o.submissions.length ? (
            <FileGallery
              bucket="submissions"
              items={o.submissions.map((x) => ({ ...x, meta: `${subName(x)} · ${hm(new Date(x.created_at))}` }))}
              canDelete={(it) => {
                const x = o.submissions.find((y) => y.id === it.id);
                return !!x && canDeleteSub(x);
              }}
              onDelete={(it) => {
                const x = o.submissions.find((y) => y.id === it.id);
                if (x) void deleteSubmission(x);
              }}
            />
          ) : (
            <span className="hint-text">{t('detail.noSubmissions')}</span>
          )}
          {r.require_upload && r.completion_mode === 'each' && people.length > 0 && (
            <span className={`hint-text ${missing.length ? 'bad' : ''}`}>
              {missing.length ? t('detail.missing', { names: missing.map((p) => p.name).join('、') }) : t('detail.allSubmitted')}
            </span>
          )}
          <input ref={moreInput} type="file" multiple hidden onChange={() => takeFiles(moreInput.current, 'more')} />
        </div>
      )}

      <div className="field" style={{ gap: 6 }}>
        <span className="kicker">{t('detail.history')}</span>
        {rows.length ? (
          <div className="history">
            {rows.map((row) => (
              <div key={row.key} className="row">
                <span className="dot" style={{ width: 8, height: 8, background: row.ok ? 'var(--green)' : 'var(--red)' }} />
                <span className="d">{localYmd(row.at) === localYmd(now) ? t('time.today') : dateLabel(localYmd(row.at))}</span>
                <span className={`who ${row.ok ? '' : 'bad'}`}>{row.ok ? `${row.time} · ${row.who}` : t('detail.notDone')}</span>
                {row.note && <span className="hnote">{row.note}</span>}
              </div>
            ))}
          </div>
        ) : (
          <span className="hint-text">{t('detail.noHistory')}</span>
        )}
      </div>

      <div className="actions">
        {stashMode ? (
          <div className="stash">
            <span className="kicker">
              {stashMode === 'complete' ? t('files.toSubmit') : t('files.toAdd')} · {stash.length}
            </span>
            <FileTray
              files={stash}
              onChange={(f) => {
                setStash(f);
                if (!f.length) setStashMode(null);
              }}
              disabled={uploading}
            />
            {stashMode === 'complete' && (
              <textarea
                className="input note-input"
                rows={2}
                maxLength={COMPLETION_NOTE_MAX}
                placeholder={t('detail.noteOptional')}
                aria-label={t('detail.noteOptional')}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => noteKeys(e, () => void submitStash())}
                disabled={uploading}
              />
            )}
            <button className="btn primary lg block" onClick={() => void submitStash()} disabled={uploading || !stash.length}>
              <IconUpload size={16} />
              {uploading ? progressLabel : stashMode === 'complete' ? t('files.submitComplete', { count: stash.length }) : t('files.submitMore', { count: stash.length })}
            </button>
            <button className="btn ghost block" onClick={clearStash} disabled={uploading}>
              {t('actions.cancel')}
            </button>
          </div>
        ) : o.completion ? (
          <button className="btn outline lg block" onClick={() => void uncomplete(o)}>
            {t('actions.undo')}
          </button>
        ) : (
          <>
            {r.require_upload && !mine ? (
              <>
                <button className="btn primary lg block" onClick={() => completeInput.current?.click()} disabled={uploading}>
                  <IconUpload size={16} />
                  {uploading ? progressLabel : t('files.pickToSubmit')}
                </button>
                <span className="hint-text" style={{ textAlign: 'center' }}>
                  {t('submit.needUploadHint')}
                </span>
              </>
            ) : (
              noteOpen ? (
                <div className="note-box">
                  <textarea
                    className="input note-input"
                    rows={3}
                    autoFocus
                    maxLength={COMPLETION_NOTE_MAX}
                    placeholder={t('detail.notePlaceholder')}
                    aria-label={t('detail.completeWithNote')}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    onKeyDown={(e) => noteKeys(e, submitNote, () => setNoteOpen(false))}
                  />
                  <span className="hint-text">{t('detail.noteHint')}</span>
                  <button className="btn primary lg block" onClick={submitNote} disabled={!note.trim()}>
                    <IconCheck size={16} />
                    {t('detail.submitWithNote')}
                  </button>
                  <button
                    className="btn ghost block"
                    onClick={() => {
                      setNoteOpen(false);
                      setNote('');
                    }}
                  >
                    {t('actions.cancel')}
                  </button>
                </div>
              ) : (
                <>
                  <button className="btn primary lg block" onClick={() => requestComplete(o)}>
                    <IconCheck size={16} />
                    {t('actions.complete')}
                  </button>
                  <div className="complete-alt">
                    <button className="link-btn" onClick={() => completeInput.current?.click()} disabled={uploading}>
                      <IconPaperclip size={13} />
                      {t('files.completeWithFiles')}
                    </button>
                    <button className="link-btn" onClick={() => setNoteOpen(true)}>
                      <IconChat size={13} />
                      {t('detail.completeWithNote')}
                    </button>
                  </div>
                </>
              )
            )}
            <div className="row2">
              <button className="btn outline" onClick={() => void snooze(o, 10)}>
                {t('actions.snooze10')}
              </button>
              <button className="btn ghost" onClick={() => void snooze(o, 24 * 60)}>
                {t('actions.skipToday')}
              </button>
            </div>
          </>
        )}
        <input ref={completeInput} type="file" multiple hidden onChange={() => takeFiles(completeInput.current, 'complete')} />
        <span className="foot">
          {t('detail.createdBy', { name: creator?.name ?? '' })} · {dateLabel(localYmd(new Date(r.created_at)))}
        </span>
      </div>
    </aside>
  );
}
