import { useState, useEffect, useRef } from "react"
import { motion, useReducedMotion } from "motion/react"
import { toast } from "sonner"
import { Trash2 } from "lucide-react"
import { fetchWithAuth } from "@/lib/apiClient"
import { friendlyToast } from "../FriendlyError"
import { cn } from "@/lib/utils"
import { buttonVariants } from "@/components/ui/button"

export function DeleteConfirmationModal({ list, onClose, onConfirm }: { list: any; onClose: () => void; onConfirm: () => void }) {
  const [isDeleting, setIsDeleting] = useState(false);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);
  const prefersReducedMotion = useReducedMotion();

  useEffect(() => {
    previousActiveElement.current = document.activeElement as HTMLElement | null;
    const timer = setTimeout(() => cancelBtnRef.current?.focus(), 30);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isDeleting) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', handleKeyDown, true);
      if (
        previousActiveElement.current &&
        document.contains(previousActiveElement.current) &&
        typeof previousActiveElement.current.focus === "function"
      ) {
        previousActiveElement.current.focus({ preventScroll: true });
      }
    };
  }, [onClose, isDeleting]);

  const handleDelete = async () => {
    setIsDeleting(true);
    try {
      const res = await fetchWithAuth(`/api/elein/leads/lists/${list.id}`, { method: 'DELETE' });
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.detail || "Failed to delete list");
      }
      toast.success("List deleted");
      onConfirm();
      onClose();
    } catch (e: any) {
      friendlyToast(e?.message || 'Failed to delete list. Please try again.', e);
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: prefersReducedMotion ? 0 : 0.15 }}
        className="absolute inset-0 bg-black/50 backdrop-blur-xs"
        onClick={() => !isDeleting && onClose()}
      />
      <motion.div
        initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.96, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 8 }}
        transition={{ duration: prefersReducedMotion ? 0 : 0.18, ease: [0.16, 1, 0.3, 1] }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-lead-title"
        aria-describedby="delete-lead-desc"
        className="relative w-full max-w-md bg-card border border-border shadow-2xl rounded-xl overflow-hidden text-card-foreground"
      >
        <div className="p-6 text-center">
          <div className="w-12 h-12 rounded-full bg-destructive/10 border border-destructive/20 mx-auto flex items-center justify-center mb-5">
            <Trash2 size={20} className="text-destructive" />
          </div>
          <h2 id="delete-lead-title" className="text-lg font-bold text-foreground mb-2">Delete Lead List?</h2>
          <p id="delete-lead-desc" className="text-sm text-muted-foreground mb-7 leading-relaxed measure-card mx-auto">
            Are you sure you want to delete <strong className="text-foreground">{list.name}</strong>? This will permanently remove {list.row_count > 0 ? `${list.row_count} leads` : "all leads"} from this list. This action cannot be undone.
          </p>
          <div className="flex gap-3">
            <button
              ref={cancelBtnRef}
              type="button"
              onClick={onClose}
              disabled={isDeleting}
              className={cn(buttonVariants({ variant: "outline", size: "lg" }), "flex-1 font-semibold")}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleDelete}
              disabled={isDeleting}
              className={cn(buttonVariants({ variant: "destructiveSolid", size: "lg" }), "flex-1 font-semibold")}
            >
              {isDeleting ? "Deleting..." : "Yes, Delete"}
            </button>
          </div>
        </div>
      </motion.div>
    </div>
  );
}
