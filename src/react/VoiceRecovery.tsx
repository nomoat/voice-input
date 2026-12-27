import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { VoiceSession } from '../client/session.js';
import { listDictations, markDiscarded, markInserted, type StoredDictation } from '../client/recovery.js';
import type { VoiceStore } from '../client/store.js';
import { englishVoiceStrings, type VoiceStrings } from './strings.js';
import { defaultVoiceStore, type VoiceTextInfo } from './useVoiceInput.js';

export interface VoiceRecoveryProps {
  target: string;
  url: string;
  token?: () => Promise<string | undefined> | string | undefined;
  store?: VoiceStore;
  strings?: VoiceStrings;
  onText: (text: string, info: VoiceTextInfo) => void | Promise<void>;
  className?: string;
  Button?: (props: { onClick: () => void; primary: boolean; disabled?: boolean; children: string }) => ReactElement;
}

export function useVoiceRecovery(target: string, store: VoiceStore = defaultVoiceStore()) {
  const [items, setItems] = useState<StoredDictation[]>([]);
  const refresh = useCallback(async () => {
    try {
      const all = await listDictations(store, { target });
      setItems(all.filter((d) => (d.status === 'unfinished' ? Boolean(d.text.trim()) || d.durationMs > 0 : d.status === 'complete' && Boolean(d.text.trim() || d.tidy?.trim()))));
    } catch {
      setItems([]);
    }
  }, [store, target]);
  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);
  return { items, refresh };
}

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));

export function VoiceRecovery({ target, url, token, store = defaultVoiceStore(), strings = englishVoiceStrings, onText, className, Button }: VoiceRecoveryProps) {
  const { items, refresh } = useVoiceRecovery(target, store);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ session: string; message: string } | null>(null);
  const item = items[0];
  if (!item) return null;

  const restore = async () => {
    if (busy) return;
    setBusy(item.session);
    setFailure(null);
    try {
      let text = item.tidy ?? item.text;
      if (item.status === 'unfinished') {
        const session = await VoiceSession.restore(item.session, { url, store, ...(token ? { token } : {}) });
        const result = await session?.result;
        if (!result) {
          setFailure({ session: item.session, message: session?.state.failure === 'unauthorized' ? strings.signInAgain : strings.rejected });
          return;
        }
        text = result.text;
      }
      if (!text.trim()) return;
      await onText(text, { raw: item.text || text, tidied: Boolean(item.tidy), session: item.session, mode: 'restore' });
      await markInserted(store, item.session);
    } catch {
      setFailure({ session: item.session, message: strings.rejected });
    } finally {
      await refresh();
      setBusy(null);
    }
  };

  const discard = async () => {
    await markDiscarded(store, item.session);
    void refresh();
  };

  const action = (label: string, onClick: () => void, primary: boolean) =>
    Button ? <Button onClick={onClick} primary={primary} disabled={busy !== null}>{label}</Button> : <button type="button" disabled={busy !== null} onClick={onClick}>{label}</button>;

  const preview = item.text.length > 80 ? `${item.text.slice(0, 80)}…` : item.text;
  return (
    <div role="status" data-voice-recovery="" className={className} style={className ? undefined : { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', border: '1px solid var(--voice-border, rgba(127,127,127,0.28))', borderRadius: 12, fontSize: 13 }}>
      <span style={{ flex: 1, minWidth: 0 }}>
        <strong style={{ fontWeight: 600 }}>{strings.unfinished(minutes(item.durationMs))}</strong>
        {failure?.session === item.session ? <span style={{ display: 'block' }}>{failure.message}</span> : null}
        {preview ? <span style={{ display: 'block', color: 'var(--voice-muted, GrayText)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{preview}</span> : null}
      </span>
      {action(busy ? strings.finishing : item.status === 'complete' ? strings.insert : strings.restore, () => void restore(), true)}
      {action(strings.discard, () => void discard(), false)}
    </div>
  );
}
