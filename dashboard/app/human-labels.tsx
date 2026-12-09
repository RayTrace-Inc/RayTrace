'use client';

// Labeling: a person's own judgement of one run, exported as `human_labels` in
// `raytrace export --dataset`. The bad step is picked from the run's own calls,
// never typed: the store refuses a first_bad_step that is not a call of this
// trace. Nothing here judges quality itself; an unlabelled run exports nulls.
import { useCallback, useEffect, useState } from 'react';
import { Check, CornerDownRight, Tag, X } from 'lucide-react';
import { api } from './api';
import { type CallVerification, type Trace } from './types';

type Label = { correct: boolean | null; firstBadStep: string | null; reason: string | null } | null;

/** The label on one trace, and the two writes. */
function useLabel(traceId: string) {
  const [label, setLabel] = useState<Label>(null);
  const [draft, setDraft] = useState<Label>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const send = useCallback(async (init: RequestInit) => {
    setSaving(true); setError(null);
    try {
      const response = await api().fetch(`/raytace/traces/${encodeURIComponent(traceId)}/label`, init);
      const body = await response.json() as { human_label?: Label; error?: string };
      if (!response.ok) { setError(body.error ?? 'The label was not saved.'); return false; }
      setLabel(body.human_label ?? null); setDraft(body.human_label ?? null);
      return true;
    } catch { setError('The label was not saved.'); return false; }
    finally { setSaving(false); }
  }, [traceId]);
  useEffect(() => {
    setError(null);
    void (async () => {
      try {
        const response = await api().fetch(`/raytace/traces/${encodeURIComponent(traceId)}/label`);
        const body = await response.json() as { human_label?: Label; error?: string };
        if (!response.ok) { setError(body.error ?? 'The label could not be read.'); return; }
        setLabel(body.human_label ?? null); setDraft(body.human_label ?? null);
      } catch { setError('The label could not be read.'); }
    })();
  }, [traceId]);
  const save = () => send({ method: 'POST', headers: { 'content-type': 'application/json', 'x-raytace-experiment': '1' },
    body: JSON.stringify({ correct: draft?.correct ?? null, first_bad_step: draft?.firstBadStep ?? null, reason: draft?.reason ?? null }) });
  const remove = () => send({ method: 'DELETE', headers: { 'x-raytace-experiment': '1' } });
  return { label, draft, setDraft, save, remove, saving, error };
}

export function HumanLabels({ trace }: { trace: Trace }) {
  const { label, draft, setDraft, save, remove, saving, error } = useLabel(trace.id);
  const calls = trace.callVerifications ?? [];
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [trace.id]);
  const set = (patch: Partial<NonNullable<Label>>) => setDraft({ ...(draft ?? { correct: null, firstBadStep: null, reason: null }), ...patch });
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
        <button type="button" className="rt-button" disabled={saving} onClick={() => { setDraft(label); setOpen(false); }}>Cancel</button>
      </div>
    </div>}
  </section>;
}
