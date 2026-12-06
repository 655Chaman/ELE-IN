import { useState, useEffect, useRef } from 'react';
import { Calendar, Check, Clock, Globe, Loader2, Lock, X } from 'lucide-react';
import { fetchWithAuth } from '@/lib/apiClient';

export interface SlotCandidate {
  id: string;
  label: string;
  timeProspect: string;
  timeUser?: string;
  selected: boolean;
}

interface TimezoneSlotPickerModalProps {
  isOpen: boolean;
  onClose: () => void;
  leadName: string;
  leadId?: string | null;
  leadTimezone?: string;
  onInsertSlots: (formattedText: string) => void;
  onPaywallRequired?: () => void;
}

function generateDynamicSlots(tz: string): SlotCandidate[] {
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const candidates: SlotCandidate[] = [];
  const current = new Date();
  
  // Find next 3 upcoming business days
  while (candidates.length < 3) {
    current.setDate(current.getDate() + 1);
    const dayOfWeek = current.getDay();
    if (dayOfWeek !== 0 && dayOfWeek !== 6) { // Skip weekends
      const dayName = days[dayOfWeek];
      const hour = candidates.length === 0 ? '10:00 AM' : candidates.length === 1 ? '2:00 PM' : '11:30 AM';
      candidates.push({
        id: String(candidates.length + 1),
        label: `${dayName} ${hour}`,
        timeProspect: `${dayName} at ${hour} ${tz}`,
        selected: true
      });
    }
  }
  return candidates;
}

export function TimezoneSlotPickerModal({
  isOpen,
  onClose,
  leadName,
  leadId,
  leadTimezone = 'America/New_York',
  onInsertSlots,
  onPaywallRequired,
}: TimezoneSlotPickerModalProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);

  // Live slots fetched from /api/elein/inbox/suggested-slots with dynamic fallback
  const [slots, setSlots] = useState<SlotCandidate[]>(() => generateDynamicSlots(leadTimezone));
  const [resolvedTimezone, setResolvedTimezone] = useState<string>(leadTimezone);
  const [isLoadingSlots, setIsLoadingSlots] = useState(false);
  const [isTierLocked, setIsTierLocked] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    const controller = new AbortController();
    setIsTierLocked(false);
    setResolvedTimezone(leadTimezone || 'UTC');
    setSlots(generateDynamicSlots(leadTimezone || 'UTC'));
    setIsLoadingSlots(true);

    const params = new URLSearchParams();
    if (leadId) params.set('lead_id', leadId);
    if (leadTimezone) params.set('lead_tz', leadTimezone);
    params.set('num_slots', '3');

    fetchWithAuth(`/api/elein/inbox/suggested-slots?${params.toString()}`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!active) return;
        if (res.status === 402 || res.status === 403) {
          setIsTierLocked(true);
          return;
        }
        if (!res.ok) return;
        const json = await res.json();
        if (!active) return;
        const apiSlots = Array.isArray(json?.slots) ? json.slots : [];
        if (json?.timezone) {
          setResolvedTimezone(String(json.timezone));
        }
        if (apiSlots.length > 0) {
          setSlots(
            apiSlots.map((s: any, idx: number) => {
              let timeUser: string | undefined;
              if (s.iso_utc) {
                try {
                  timeUser = new Date(s.iso_utc).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  });
                } catch {
                  timeUser = undefined;
                }
              }
              return {
                id: String(s.slot_index ?? idx + 1),
                label: s.short_label || s.formatted_label || `Slot ${idx + 1}`,
                timeProspect: s.formatted_label || s.short_label || `Slot ${idx + 1}`,
                timeUser,
                selected: true,
              };
            })
          );
        }
      })
      .catch(() => {
        // Offline / local fallback already populated
      })
      .finally(() => {
        if (active) setIsLoadingSlots(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [isOpen, leadId, leadTimezone]);

  useEffect(() => {
    if (!isOpen) {
      if (
        previousActiveElement.current &&
        document.contains(previousActiveElement.current) &&
        typeof previousActiveElement.current.focus === "function"
      ) {
        previousActiveElement.current.focus({ preventScroll: true });
      }
      previousActiveElement.current = null;
      return;
    }

    previousActiveElement.current = document.activeElement as HTMLElement | null;
    setTimeout(() => {
      const firstFocusable = containerRef.current?.querySelector<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
      );
      firstFocusable?.focus();
    }, 20);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }

      if (e.key === 'Tab' && containerRef.current) {
        const focusable = Array.from(
          containerRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
          )
        ).filter((el) => el.offsetParent !== null);

        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }

        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (e.shiftKey) {
          if (document.activeElement === first || !containerRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !containerRef.current.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const selectedCount = slots.filter((s) => s.selected).length;

  const toggleSlot = (id: string) => {
    setSlots((prev) =>
      prev.map((s) => (s.id === id ? { ...s, selected: !s.selected } : s))
    );
  };

  const handleConfirm = () => {
    const selected = slots.filter((s) => s.selected);
    if (selected.length === 0) return;
    const lines = selected.map((s) => `• ${s.timeProspect}`);
    const text = `Here are a few times that work well on my calendar:\n${lines.join(
      '\n'
    )}\n\nDo any of these work on your end, ${leadName || 'there'}?`;
    onInsertSlots(text);
    onClose();
  };

  return (
    <div 
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs animate-in fade-in duration-200"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div 
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tz-modal-title"
        className="w-full max-w-md rounded-xl bg-card border border-border p-5 shadow-2xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center text-primary">
              <Calendar size={18} />
            </div>
            <div>
              <h3 id="tz-modal-title" className="text-sm font-bold text-foreground">
                Propose Meeting Slots
              </h3>
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground mt-0.5">
                <Globe size={11} className="text-primary" />
                <span>Prospect Timezone: <strong className="text-foreground">{resolvedTimezone}</strong></span>
                {isLoadingSlots && <Loader2 size={11} className="animate-spin text-primary ml-1" />}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="text-muted-foreground hover:text-foreground p-1 rounded-lg transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
          >
            <X size={16} />
          </button>
        </div>

        <div className="space-y-2 py-1">
          <p className="text-xs text-muted-foreground">
            Select optimal calendar windows aligned to {leadName}'s business hours:
          </p>

          {isTierLocked && (
            <div className="p-2.5 rounded-lg border border-warning/30 bg-warning/10 text-xs flex items-center justify-between gap-2 text-foreground">
              <div className="flex items-center gap-2 min-w-0">
                <Lock size={13} className="text-warning shrink-0" />
                <span>Smart server-side calendar optimization requires Pro. Using timezone fallback preview.</span>
              </div>
              {onPaywallRequired && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onPaywallRequired();
                  }}
                  className="text-primary font-semibold hover:underline shrink-0 cursor-pointer"
                >
                  Upgrade
                </button>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            {slots.map((slot) => (
              <button
                key={slot.id}
                type="button"
                role="checkbox"
                aria-checked={slot.selected}
                onClick={() => toggleSlot(slot.id)}
                className={`w-full p-3 rounded-lg border flex items-center justify-between cursor-pointer transition-all text-left focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none ${
                  slot.selected
                    ? 'bg-primary/10 border-primary/40 text-foreground'
                    : 'bg-muted/30 border-border text-muted-foreground hover:bg-muted/60'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div
                    className={`w-4 h-4 rounded-md flex items-center justify-center border shrink-0 transition-all ${
                      slot.selected
                        ? 'bg-primary border-primary text-primary-foreground'
                        : 'border-muted-foreground/40 bg-background'
                    }`}
                  >
                    {slot.selected && <Check size={11} strokeWidth={3} />}
                  </div>
                  <div className="min-w-0">
                    <span className="text-xs font-semibold block truncate">{slot.timeProspect}</span>
                    {slot.timeUser && (
                      <span className="text-[11px] text-muted-foreground">Your local time: {slot.timeUser}</span>
                    )}
                  </div>
                </div>
                <Clock size={13} className="text-muted-foreground shrink-0" />
              </button>
            ))}
          </div>
        </div>

        <div className="pt-2 border-t border-border flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={selectedCount === 0}
            onClick={handleConfirm}
            className="px-4 py-1.5 rounded-lg text-xs font-semibold bg-primary hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed text-primary-foreground shadow-xs flex items-center gap-1.5 cursor-pointer transition-all focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
          >
            <Check size={13} />
            <span>Insert Selected Slots</span>
          </button>
        </div>
      </div>
    </div>
  );
}
