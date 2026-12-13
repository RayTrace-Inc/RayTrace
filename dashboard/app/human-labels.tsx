'use client';

// Labeling: a person's own judgement of one run, exported as `human_labels` in
// `raytrace export --dataset`. The bad step is picked from the run's own calls,
// never typed: the store refuses a first_bad_step that is not a call of this
// trace. Nothing here judges quality itself; an unlabelled run exports nulls.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CornerDownRight, Tag, X } from 'lucide-react';
import { api } from './api';
import { applyFetchedLabelState, applySavedLabelState, isCurrentLabelWrite, type HumanLabel } from './human-labels-state';
import { type CallVerification, type Trace } from './types';

/** The label on one trace, and the two writes. */
function useLabel(traceId: string) {
  const [label, setLabel] = useState<HumanLabel>(null);
  const [draft, setDraft] = useState<HumanLabel>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const activeTrace = useRef(traceId);
  const traceGeneration = useRef(0);
  const edited = useRef(false);
  const editRevision = useRef(0);
  const mutated = useRef(false);
  const fetchAbort = useRef<AbortController | null>(null);

  const editDraft = useCallback((next: HumanLabel | ((prev: HumanLabel) => HumanLabel)) => {
    edited.current = true;
    editRevision.current += 1;
    setDraft(next);
  }, []);

  const send = useCallback(async (init: RequestInit) => {
    const targetTrace = traceId;
    const startedGeneration = traceGeneration.current;
    const isCurrent = () => isCurrentLabelWrite(activeTrace.current, targetTrace, traceGeneration.current, startedGeneration);
    const submittedRevision = editRevision.current;
    mutated.current = true;
    fetchAbort.current?.abort();
    setSaving(true); setError(null);
    try {
      const response = await api().fetch(`/raytace/traces/${encodeURIComponent(targetTrace)}/label`, init);
      const body = await response.json() as { human_label?: HumanLabel; error?: string };
      if (!isCurrent()) return false;
      if (!response.ok) { setError(body.error ?? 'The label was not saved.'); return false; }
      const saved = body.human_label ?? null;
      const editedSinceSave = editRevision.current !== submittedRevision;
      if (!editedSinceSave) edited.current = false;
      setLabel(saved);
      setDraft((current) => applySavedLabelState(current, saved, editedSinceSave));
      return !editedSinceSave;
    } catch {
      if (isCurrent()) setError('The label was not saved.');
      return false;
    } finally {
      if (isCurrent()) setSaving(false);
    }
  }, [traceId]);

  useEffect(() => {
    traceGeneration.current += 1;
    activeTrace.current = traceId;
    edited.current = false;
    mutated.current = false;
    fetchAbort.current?.abort();
    const controller = new AbortController();
    fetchAbort.current = controller;
    setLabel(null);
    setDraft(null);
    setError(null);
    setSaving(false);

    void (async () => {
      try {
        const response = await api().fetch(`/raytace/traces/${encodeURIComponent(traceId)}/label`, { signal: controller.signal });
        const body = await response.json() as { human_label?: HumanLabel; error?: string };
        if (controller.signal.aborted || activeTrace.current !== traceId) return;
        if (!response.ok) { setError(body.error ?? 'The label could not be read.'); return; }
        const fetched = body.human_label ?? null;
        if (!mutated.current) setLabel(fetched);
        setDraft((prevDraft) => applyFetchedLabelState(
          { label: null, draft: prevDraft, edited: edited.current, mutated: mutated.current },
          fetched,
        ).draft);
      } catch {
        if (!controller.signal.aborted && activeTrace.current === traceId) {
          setError('The label could not be read.');
        }
      }
    })();

    return () => { traceGeneration.current += 1; controller.abort(); };
  }, [traceId]);

  const save = () => send({ method: 'POST', headers: { 'content-type': 'application/json', 'x-raytace-experiment': '1' },
    body: JSON.stringify({ correct: draft?.correct ?? null, first_bad_step: draft?.firstBadStep ?? null, reason: draft?.reason ?? null }) });
  const remove = () => send({ method: 'DELETE', headers: { 'x-raytace-experiment': '1' } });
  const resetDraft = useCallback(() => { edited.current = false; setDraft(label); }, [label]);
  return { label, draft, setDraft: editDraft, resetDraft, save, remove, saving, error };
}

export function HumanLabels({ trace }: { trace: Trace }) {
  const { label, draft, setDraft, resetDraft, save, remove, saving, error } = useLabel(trace.id);
  const calls = trace.callVerifications ?? [];
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [trace.id]);
  const set = (patch: Partial<NonNullable<HumanLabel>>) => setDraft((prev) => ({ ...(prev ?? { correct: null, firstBadStep: null, reason: null }), ...patch }));
  const dirty = ['correct', 'firstBadStep', 'reason'].some((key) => (draft?.[key as 'correct'] ?? null) !== (label?.[key as 'correct'] ?? null));
  const step = label?.firstBadStep ? calls.findIndex((call) => call.call_id === label.firstBadStep) + 1 : 0;

  return <section className="rt-label" aria-label="Your label">
    <header>
      <span className="eyebrow">YOUR LABEL</span>
      {label
        ? <span className={`rt-label-set ${label.correct === false ? 'wrong' : label.correct === true ? 'right' : ''}`}>
          {label.correct === true ? 'Correct' : label.correct === false ? 'Wrong' : 'Marked'}
          {step > 0 && <> <CornerDownRight size={12} /> first bad step #{step}</>}
          {label.reason && <em title={label.reason}>{label.reason}</em>}
        </span>
        : <span className="rt-label-set none">Not labelled — the dataset export writes nulls for this run.</span>}
      <span className="rt-actions"><button type="button" className="rt-button" onClick={() => setOpen(!open)}>
        <Tag size={14} /> {label ? 'Edit label' : 'Label this run'}
      </button></span>
    </header>

    {open && <div className="rt-label-form">
      <p className="rt-label-note">Your own judgement, not a model's. It is stored beside the evidence and lands in <code>raytrace export --dataset</code> as <code>human_labels</code>.</p>
      <div className="rt-label-row">
        <button type="button" className={`rt-button ${draft?.correct === false ? 'primary' : ''}`} aria-pressed={draft?.correct === false}
          onClick={() => set({ correct: false })}><X size={14} /> Wrong</button>
        <button type="button" className={`rt-button ${draft?.correct === true ? 'primary' : ''}`} aria-pressed={draft?.correct === true}
          onClick={() => set({ correct: true })}><Check size={14} /> Correct</button>
        <button type="button" className="rt-button" onClick={() => set({ correct: null, firstBadStep: null })}>Clear verdict</button>
      </div>
      <label className="rt-label-field">First bad step
        <select value={draft?.firstBadStep ?? ''} onChange={(event) => set({ firstBadStep: event.target.value || null, correct: event.target.value ? false : draft?.correct ?? null })}>
          <option value="">— none: the run is fine —</option>
          {calls.map((call: CallVerification, index) => <option key={call.call_id} value={call.call_id}>
            #{index + 1} {call.name}{call.proposed ? ` — ${call.proposed.replace(/\s+/g, ' ').slice(0, 70)}` : ''}
          </option>)}
        </select>
      </label>
      <label className="rt-label-field">Why (optional)
        <textarea rows={2} maxLength={500} value={draft?.reason ?? ''} placeholder="ran the wrong test suite, then reported success"
          onChange={(event) => set({ reason: event.target.value || null })} />
      </label>
      {error && <p className="rt-label-error" role="alert">{error}</p>}
      <div className="rt-actions">
        <button type="button" className="rt-button primary" disabled={saving || !dirty} onClick={() => void save().then((ok) => { if (ok) setOpen(false); })}>{saving ? 'Saving…' : 'Save label'}</button>
        {label && <button type="button" className="rt-button" disabled={saving} onClick={() => void remove().then((ok) => { if (ok) setOpen(false); })}>Remove label</button>}
        <button type="button" className="rt-button" disabled={saving} onClick={() => { resetDraft(); setOpen(false); }}>Cancel</button>
      </div>
    </div>}
  </section>;
}
