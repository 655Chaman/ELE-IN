import { useEffect, useRef } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import { AlertTriangle, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { buttonVariants } from '@/components/ui/button';

interface ConfirmModalProps {
  isOpen: boolean;
  onClose?: () => void;
  onCancel?: () => void;
  onConfirm: () => void;
  title: string;
  message?: string;
  description?: string;
  confirmText?: string;
  confirmLabel?: string;
  cancelText?: string;
  isDestructive?: boolean;
}

export function ConfirmModal({
  isOpen,
  onClose,
  onCancel,
  onConfirm,
  title,
  message,
  description,
  confirmText,
  confirmLabel,
  cancelText = "Cancel",
  isDestructive = true,
}: ConfirmModalProps) {
  const handleDismiss = onClose ?? onCancel ?? (() => {});
  const bodyText = message ?? description ?? "";
  const confirmButtonText = confirmText ?? confirmLabel ?? "Confirm";
  const containerRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);
  const prefersReducedMotion = useReducedMotion();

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

    const timer = setTimeout(() => {
      cancelButtonRef.current?.focus();
    }, 30);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleDismiss();
        return;
      }

      if (e.key === 'Tab' && containerRef.current) {
        const focusable = Array.from(
          containerRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
          )
        ).filter(el => el.offsetParent !== null);

        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }

        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (e.shiftKey) {
          if (document.activeElement === first) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isOpen, onClose, onCancel]);

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: prefersReducedMotion ? 0 : 0.16 }}
            onClick={handleDismiss}
            className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs"
          />
          <div className="fixed inset-0 z-50 flex items-center justify-center pointer-events-none p-4">
            <motion.div
              ref={containerRef}
              initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 8 }}
              transition={{ duration: prefersReducedMotion ? 0 : 0.18, ease: [0.16, 1, 0.3, 1] }}
              role="dialog"
              aria-modal="true"
              aria-labelledby="confirm-modal-title"
              aria-describedby="confirm-modal-desc"
              className="w-full max-w-[28rem] bg-card border border-border rounded-xl shadow-2xl overflow-hidden pointer-events-auto flex flex-col relative text-card-foreground"
            >
              <button
                type="button"
                aria-label="Close dialog"
                onClick={handleDismiss}
                className="absolute top-5 right-5 size-9 rounded-full bg-muted/70 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X size={16} />
              </button>

              <div className="p-6 sm:p-7">
                <div className={cn(
                  "size-11 rounded-xl border flex items-center justify-center mb-5",
                  isDestructive
                    ? "bg-destructive/10 border-destructive/20 text-destructive"
                    : "bg-primary/10 border-primary/20 text-primary"
                )}>
                  <AlertTriangle className="size-5" />
                </div>

                <h2 id="confirm-modal-title" className="text-lg font-bold text-foreground mb-2 pr-8">
                  {title}
                </h2>
                <p id="confirm-modal-desc" className="text-sm text-muted-foreground leading-relaxed measure-card mb-7">
                  {bodyText}
                </p>

                <div className="flex items-center gap-3 w-full">
                  <button
                    ref={cancelButtonRef}
                    type="button"
                    onClick={handleDismiss}
                    className={cn(buttonVariants({ variant: "outline", size: "lg" }), "flex-1 font-semibold")}
                  >
                    {cancelText}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onConfirm();
                      if (onClose) onClose();
                    }}
                    className={cn(
                      buttonVariants({
                        variant: isDestructive ? "destructiveSolid" : "default",
                        size: "lg",
                      }),
                      "flex-1 font-semibold"
                    )}
                  >
                    {confirmButtonText}
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        </>
      )}
    </AnimatePresence>
  );
}
