import { useRef, useCallback, useEffect } from 'react';
import { toast } from 'sonner';

interface PendingDispatch {
  id: string;
  senderName: string;
  leadId: string | null;
  messageText: string;
  timeoutId: NodeJS.Timeout;
  dispatchFn: (isKeepalive?: boolean) => Promise<void>;
}

export function useUndoSend() {
  const pendingQueueRef = useRef<Map<string, PendingDispatch>>(new Map());
  const onUndoLatestRef = useRef<(() => void) | null>(null);

  // INB-11: Global Cmd+Z / Ctrl+Z keyboard listener to trigger undo while send countdown is active
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        if (onUndoLatestRef.current) {
          e.preventDefault();
          onUndoLatestRef.current();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, []);

  // Unmount cleanup: cancel pending un-dispatched timers and clear active undo hook
  // so navigating away or switching workspaces cannot bleed a countdown send across tenants.
  useEffect(() => {
    return () => {
      pendingQueueRef.current.forEach((item) => {
        clearTimeout(item.timeoutId);
      });
      pendingQueueRef.current.clear();
      onUndoLatestRef.current = null;
    };
  }, []);

  const queueSend = useCallback(
    (
      payload: {
        senderName: string;
        leadId: string | null;
        messageText: string;
      },
      onActualDispatch: (isKeepalive?: boolean) => Promise<void>,
      onUndo: (restoredText: string) => void,
      delayMs: number = 4000
    ) => {
      const dispatchId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `send-${crypto.randomUUID()}`
          : `send-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      const timeoutId = setTimeout(async () => {
        pendingQueueRef.current.delete(dispatchId);
        if (onUndoLatestRef.current === triggerUndo) {
          onUndoLatestRef.current = null;
        }
        try {
          await onActualDispatch();
        } catch {
          // Handled in onActualDispatch
        }
      }, delayMs);

      pendingQueueRef.current.set(dispatchId, {
        id: dispatchId,
        senderName: payload.senderName,
        leadId: payload.leadId,
        messageText: payload.messageText,
        timeoutId,
        dispatchFn: onActualDispatch,
      });

      function triggerUndo() {
        const item = pendingQueueRef.current.get(dispatchId);
        if (item) {
          clearTimeout(item.timeoutId);
          pendingQueueRef.current.delete(dispatchId);
          if (onUndoLatestRef.current === triggerUndo) {
            onUndoLatestRef.current = null;
          }
          onUndo(item.messageText);
          toast.dismiss(dispatchId);
          toast.success('Send undone. Draft restored.');
        }
      }

      onUndoLatestRef.current = triggerUndo;

      // INB-20: Clean user-facing countdown message without code comment leak
      toast.info(`Sending reply in ${Math.round(delayMs / 1000)}s...`, {
        id: dispatchId,
        duration: delayMs,
        action: {
          label: 'Undo (Cmd+Z)',
          onClick: triggerUndo,
        },
      });
    },
    []
  );

  return { queueSend };
}
